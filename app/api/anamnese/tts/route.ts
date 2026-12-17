import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { lookupUser, debit } from '@/lib/aiCreditsClient'
import { estimateMinutes } from '@/lib/ttsService'
import { z } from 'zod'
import { sintetizarFala, mensagemTtsLegivel, type ErroTts } from '@/lib/geminiTts'

/**
 * TTS do CLIENTE de anamnese — voz Gemini por personagem (verbatim).
 *
 * Lê à letra o texto gerado pelo Claude (NÃO gera resposta própria, ao contrário
 * do gemini:speak do Retiro). Usa o modelo de TTS dedicado do Gemini via REST.
 * A GEMINI_API_KEY fica server-side. Débito: voice_tts × estimateMinutes —
 * exatamente como /api/tts (voz do Supervisor/Hugo).
 */

const VOICES = ['Kore', 'Aoede', 'Charon', 'Puck', 'Fenrir', 'Leda'] as const

const Schema = z.object({
  text: z.string().min(1).max(4096),
  voice: z.enum(VOICES).default('Kore'),
})

const CENTS_PER_MINUTE = 6 // alinhado com /api/tts

export async function POST(req: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Não autenticado' }, { status: 401 })

  const body = await req.json().catch(() => null)
  const parsed = Schema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: 'Pedido inválido' }, { status: 400 })
  const { text, voice } = parsed.data

  const lmsUser = await lookupUser(user.email!).catch(() => null)
  if (!lmsUser) return NextResponse.json({ error: 'Conta LMS não encontrada', code: 'NO_LMS_ACCOUNT' }, { status: 404 })

  const minutes = estimateMinutes(text)
  const costCents = Math.max(1, Math.ceil(minutes * CENTS_PER_MINUTE))

  // Admin tem bypass (o LMS trata internamente)
  if (!lmsUser.isAdmin && lmsUser.balanceCents < costCents) {
    return NextResponse.json(
      { error: 'Saldo insuficiente para usar voz', code: 'INSUFFICIENT_BALANCE', costCents, balanceCents: lmsUser.balanceCents },
      { status: 402 },
    )
  }

  try {
    // O modelo vem de GEMINI_TTS_MODEL (com fallback automático para o outro); o WAV sai sempre com UM só cabeçalho (lib/geminiTts.ts).
    const { wav, modelo, tentativas } = await sintetizarFala({ texto: text, voz: voice, apiKey: process.env.GEMINI_API_KEY })
    if (tentativas.length) console.warn('[anamnese/tts] fallback para', modelo, 'depois de', JSON.stringify(tentativas))

    // Só se cobra DEPOIS de o áudio estar gerado (admin isento no LMS). Se a síntese falhar acima, não se desconta nada.
    await debit(lmsUser.userId, 'voice_tts', minutes, `Anamnese voz cliente (${voice})`).catch(err =>
      console.error('[anamnese/tts] debit failed:', err.message),
    )

    return new Response(new Uint8Array(wav), {
      headers: { 'Content-Type': 'audio/wav', 'Content-Length': String(wav.length), 'Cache-Control': 'no-store' },
    })
  } catch (err: unknown) {
    const e = err as ErroTts
    console.error('[anamnese/tts] falhou:', e?.codigo ?? 'ERRO', JSON.stringify(e?.tentativas ?? []))
    return NextResponse.json({ error: mensagemTtsLegivel(e), code: e?.codigo ?? 'TTS_UPSTREAM' }, { status: 503 })
  }
}

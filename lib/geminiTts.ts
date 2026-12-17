/**
 * geminiTts.ts — voz Gemini (TTS) com modelo configurável, fallback automático e WAV sempre válido.
 *
 * Porquê (17/12/2026): a Google anunciou (sem confirmação oficial) o fim do gemini-2.5-flash-preview-tts e do
 * gemini-2.5-pro-preview-tts a 18/12/2026; os substitutos são gemini-3.8-flash-tts e gemini-3.8-flash-lite-tts.
 *  - O modelo vem de GEMINI_TTS_MODEL (valor por defeito = o actual, para a migração poder ser ligada por configuração).
 *  - Se a chamada falhar (HTTP de erro, sem áudio, resposta inválida), tenta-se o modelo seguinte da lista (GEMINI_TTS_FALLBACK_MODEL,
 *    por defeito o outro de ambas as gerações), sem o utilizador dar por isso.
 *  - Medido em staging: os modelos 2.5 devolvem PCM L16 «cru» (mime audio/L16, rate=24000) mas os 3.8 devolvem um WAV completo
 *    (mime audio/wav, a começar por «RIFF»). Embrulhar o 3.8 num segundo cabeçalho WAV dá áudio estragado: por isso só se embrulha PCM.
 *  - Quem chama só debita créditos DEPOIS de `sintetizarFala` devolver (ver app/api/anamnese/tts/route.ts).
 */

export const TTS_MODELO_ACTUAL = "gemini-2.5-flash-preview-tts";
export const TTS_MODELO_NOVO = "gemini-3.8-flash-tts";

export interface ConfigTts { primario: string; alternativos: string[] }

/** Lê a configuração: primário = GEMINI_TTS_MODEL (por defeito o actual); alternativo = GEMINI_TTS_FALLBACK_MODEL (por defeito o «outro»). */
export function configTts(env: Record<string, string | undefined> = process.env): ConfigTts {
  const limpo = (v?: string) => String(v ?? "").trim().replace(/^models\//, "");
  const primario = limpo(env.GEMINI_TTS_MODEL) || TTS_MODELO_ACTUAL;
  const pedido = limpo(env.GEMINI_TTS_FALLBACK_MODEL);
  const porDefeito = primario === TTS_MODELO_NOVO ? TTS_MODELO_ACTUAL : TTS_MODELO_NOVO;
  const alternativos = [pedido && pedido !== primario ? pedido : porDefeito];
  return { primario, alternativos };
}

export class ErroTts extends Error {
  codigo: "TTS_NOT_CONFIGURED" | "TTS_UPSTREAM" | "TTS_NO_AUDIO";
  tentativas: { modelo: string; motivo: string }[];
  constructor(codigo: ErroTts["codigo"], mensagem: string, tentativas: { modelo: string; motivo: string }[] = []) {
    super(mensagem); this.codigo = codigo; this.tentativas = tentativas;
  }
}

/** Mensagem para o aluno (português de Portugal, sem pormenores técnicos). */
export function mensagemTtsLegivel(e: unknown): string {
  const c = (e as ErroTts)?.codigo;
  if (c === "TTS_NOT_CONFIGURED") return "A voz não está disponível neste momento.";
  return "Não foi possível gerar a voz agora. Não foi cobrado nada. Tenta de novo dentro de momentos.";
}

/** Embrulha PCM (L16, mono) num contentor WAV reproduzível por <audio>. */
export function pcmParaWav(pcm: Buffer, sampleRate: number, channels = 1, bitsPerSample = 16): Buffer {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8, blockAlign = (channels * bitsPerSample) / 8;
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(byteRate, 28);
  h.writeUInt16LE(blockAlign, 32); h.writeUInt16LE(bitsPerSample, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

export const ehWav = (b: Buffer) => b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE";

/** Lê um WAV PCM e devolve o áudio cru; null se não for PCM 16 bits legível. Ignora chunks extra (LIST, etc.) antes e depois do «data». */
export function lerWavPcm(b: Buffer): { pcm: Buffer; taxa: number; canais: number } | null {
  if (!ehWav(b)) return null;
  let taxa = 0, canais = 0, bits = 0, formato = 0, o = 12;
  while (o + 8 <= b.length) {
    const id = b.subarray(o, o + 4).toString("latin1"); const tam = b.readUInt32LE(o + 4);
    if (id === "fmt " && o + 8 + 16 <= b.length) { formato = b.readUInt16LE(o + 8); canais = b.readUInt16LE(o + 10); taxa = b.readUInt32LE(o + 12); bits = b.readUInt16LE(o + 22); }
    if (id === "data") {
      const fim = tam === 0xffffffff || o + 8 + tam > b.length ? b.length : o + 8 + tam; // cabeçalho «em streaming» ou truncado: usa o que há
      return formato === 1 && bits === 16 && taxa > 0 && canais > 0 ? { pcm: b.subarray(o + 8, fim), taxa, canais } : null;
    }
    o += 8 + tam + (tam % 2);
  }
  return null;
}

/** Converte o que a Gemini devolveu num WAV único e canónico: PCM ganha UM cabeçalho; um WAV (3.8) é reescrito com tamanhos certos e sem chunks extra. */
export function paraWavUnico(bytes: Buffer, mime: string | undefined): Buffer {
  if (ehWav(bytes) || /audio\/(x-)?wav|audio\/wave/i.test(mime ?? "")) {
    const w = lerWavPcm(bytes);
    return w ? pcmParaWav(Buffer.from(w.pcm), w.taxa, w.canais) : bytes; // formato inesperado: não mexer (nunca embrulhar um WAV)
  }
  const taxa = (mime ?? "").match(/rate=(\d+)/i);
  const canais = (mime ?? "").match(/channels=(\d+)/i);
  return pcmParaWav(bytes, taxa ? parseInt(taxa[1], 10) : 24000, canais ? parseInt(canais[1], 10) : 1);
}

export interface PedidoTts { texto: string; voz: string; apiKey: string | undefined; config?: ConfigTts; fetchImpl?: typeof fetch; timeoutMs?: number }
export interface ResultadoTts { wav: Buffer; modelo: string; tentativas: { modelo: string; motivo: string }[] }

/** Sintetiza com o modelo primário e, se falhar, com os alternativos. Só devolve com áudio válido; senão lança ErroTts (nada a cobrar). */
export async function sintetizarFala(p: PedidoTts): Promise<ResultadoTts> {
  if (!p.apiKey) throw new ErroTts("TTS_NOT_CONFIGURED", "TTS_NOT_CONFIGURED");
  const cfg = p.config ?? configTts();
  const f = p.fetchImpl ?? fetch;
  const tentativas: { modelo: string; motivo: string }[] = [];
  for (const modelo of [cfg.primario, ...cfg.alternativos]) {
    try {
      const res = await f(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": p.apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: p.texto }] }],
          generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: p.voz } } } },
        }),
        signal: AbortSignal.timeout(p.timeoutMs ?? 30000),
      });
      if (!res.ok) { tentativas.push({ modelo, motivo: `http_${res.status}` }); continue; }
      const dados: any = await res.json().catch(() => null);
      const parte = dados?.candidates?.[0]?.content?.parts?.find((x: any) => x?.inlineData?.data);
      if (!parte) { tentativas.push({ modelo, motivo: "sem_audio" }); continue; }
      const bytes = Buffer.from(parte.inlineData.data, "base64");
      if (bytes.length < 200) { tentativas.push({ modelo, motivo: "audio_vazio" }); continue; }
      return { wav: paraWavUnico(bytes, parte.inlineData.mimeType), modelo, tentativas };
    } catch (e: any) {
      tentativas.push({ modelo, motivo: e?.name === "TimeoutError" ? "timeout" : "erro_de_rede" });
    }
  }
  throw new ErroTts(tentativas.some((t) => t.motivo === "sem_audio" || t.motivo === "audio_vazio") ? "TTS_NO_AUDIO" : "TTS_UPSTREAM", "TTS falhou em todos os modelos", tentativas);
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { lerWavPcm, configTts, sintetizarFala, paraWavUnico, pcmParaWav, ehWav, ErroTts, mensagemTtsLegivel, TTS_MODELO_ACTUAL, TTS_MODELO_NOVO } from "./geminiTts.ts";

const pcm = Buffer.alloc(4800, 7);
const b64 = (b: Buffer) => b.toString("base64");
const resp = (parte: any, status = 200) => new Response(status === 200 ? JSON.stringify({ candidates: [{ content: { parts: [parte] } }] }) : "erro", { status });
const fakeFetch = (respostas: Array<() => Response | Promise<Response>>, chamadas: string[] = []) => (async (url: any) => { chamadas.push(String(url).split("/models/")[1].split(":")[0]); const r = respostas[Math.min(chamadas.length - 1, respostas.length - 1)]; return r(); }) as unknown as typeof fetch;

test("configuração: por defeito o modelo actual com fallback para o novo; invertido quando o primário é o novo", () => {
  assert.deepEqual(configTts({}), { primario: TTS_MODELO_ACTUAL, alternativos: [TTS_MODELO_NOVO] });
  assert.deepEqual(configTts({ GEMINI_TTS_MODEL: "models/gemini-3.8-flash-tts" }), { primario: TTS_MODELO_NOVO, alternativos: [TTS_MODELO_ACTUAL] });
  assert.deepEqual(configTts({ GEMINI_TTS_MODEL: "gemini-3.8-flash-tts", GEMINI_TTS_FALLBACK_MODEL: "gemini-3.8-flash-lite-tts" }).alternativos, ["gemini-3.8-flash-lite-tts"]);
  assert.deepEqual(configTts({ GEMINI_TTS_MODEL: "x", GEMINI_TTS_FALLBACK_MODEL: "x" }).alternativos, [TTS_MODELO_NOVO]);
});

test("PCM ganha UM cabeçalho; WAV já completo (3.8) fica como está, sem segundo cabeçalho", () => {
  const w = paraWavUnico(pcm, "audio/L16;codec=pcm;rate=24000");
  assert.equal(w.length, 44 + pcm.length); assert.ok(ehWav(w)); assert.equal(w.readUInt32LE(24), 24000);
  const completo = pcmParaWav(pcm, 24000);
  const r = paraWavUnico(completo, "audio/wav");
  assert.equal(r.length, completo.length); assert.equal(r.subarray(44, 48).toString("latin1") === "RIFF", false);
  assert.equal(paraWavUnico(completo, undefined).length, completo.length); // mesmo sem mime, o RIFF decide
  assert.equal(paraWavUnico(pcm, "audio/l16; rate=16000; channels=1").readUInt32LE(24), 16000);
});

test("fallback: o primário falha (410) e o alternativo responde; o resultado diz qual foi", async () => {
  const chamadas: string[] = [];
  const f = fakeFetch([() => resp({}, 410), () => resp({ inlineData: { data: b64(completoWav()), mimeType: "audio/wav" } })], chamadas);
  const r = await sintetizarFala({ texto: "Olá", voz: "Kore", apiKey: "k", config: configTts({}), fetchImpl: f });
  assert.deepEqual(chamadas, [TTS_MODELO_ACTUAL, TTS_MODELO_NOVO]); assert.equal(r.modelo, TTS_MODELO_NOVO);
  assert.deepEqual(r.tentativas, [{ modelo: TTS_MODELO_ACTUAL, motivo: "http_410" }]); assert.ok(ehWav(r.wav));
});
function completoWav() { return pcmParaWav(pcm, 24000); }

test("fallback também quando vem 200 sem áudio, áudio vazio ou a rede falha", async () => {
  for (const mau of [() => resp({ text: "sem audio" }), () => resp({ inlineData: { data: b64(Buffer.alloc(10)), mimeType: "audio/l16" } }), () => { throw new TypeError("rede"); }]) {
    const chamadas: string[] = [];
    const f = fakeFetch([mau, () => resp({ inlineData: { data: b64(pcm), mimeType: "audio/L16;rate=24000" } })], chamadas);
    const r = await sintetizarFala({ texto: "x", voz: "Kore", apiKey: "k", fetchImpl: f });
    assert.equal(chamadas.length, 2); assert.equal(r.modelo, TTS_MODELO_NOVO);
  }
});

test("todos os modelos falham: lança erro com o código certo e mensagem legível que diz que não foi cobrado nada", async () => {
  const f = fakeFetch([() => resp({}, 404)]);
  const e: any = await sintetizarFala({ texto: "x", voz: "Kore", apiKey: "k", fetchImpl: f }).then(() => null, (x) => x);
  assert.ok(e instanceof ErroTts); assert.equal(e.codigo, "TTS_UPSTREAM"); assert.equal(e.tentativas.length, 2);
  assert.match(mensagemTtsLegivel(e), /Não foi cobrado nada/); assert.doesNotMatch(mensagemTtsLegivel(e), /[{\[]|http|Gemini/i);
  const e2: any = await sintetizarFala({ texto: "x", voz: "Kore", apiKey: "k", fetchImpl: fakeFetch([() => resp({ text: "n" })]) }).then(() => null, (x) => x);
  assert.equal(e2.codigo, "TTS_NO_AUDIO");
  const e3: any = await sintetizarFala({ texto: "x", voz: "Kore", apiKey: undefined }).then(() => null, (x) => x);
  assert.equal(e3.codigo, "TTS_NOT_CONFIGURED");
});

test("a chave nunca vai no URL nem no erro", async () => {
  let url = "";
  const f = (async (u: any, init: any) => { url = String(u); assert.equal(init.headers["x-goog-api-key"], "SEGREDO"); return resp({}, 500); }) as unknown as typeof fetch;
  const e: any = await sintetizarFala({ texto: "x", voz: "Kore", apiKey: "SEGREDO", fetchImpl: f }).then(() => null, (x) => x);
  assert.doesNotMatch(url, /SEGREDO/); assert.doesNotMatch(JSON.stringify(e.tentativas) + e.message, /SEGREDO/);
});

test("regra da cobrança: nas rotas, o débito vem DEPOIS da síntese e nunca no ramo de erro", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../app/api/anamnese/tts/route.ts", import.meta.url), "utf8");
  const sint = src.indexOf("sintetizarFala({"), deb = src.indexOf("debit(lmsUser.userId"), cat = src.indexOf("} catch (err");
  assert.ok(sint > 0 && deb > sint, "o débito tem de vir depois da síntese");
  assert.ok(cat > deb, "o ramo de erro vem depois do débito");
  assert.equal(src.slice(cat).includes("debit("), false, "o ramo de erro nunca debita");
  assert.match(src, /mensagemTtsLegivel\(e\)/);
});

test("WAV do 3.8 com chunk extra depois do «data» ou tamanho em streaming sai canónico (44 bytes de cabeçalho, tamanhos certos)", () => {
  const base = pcmParaWav(pcm, 24000);
  const extra = Buffer.concat([base, Buffer.from("LIST"), Buffer.from([4, 0, 0, 0]), Buffer.from("abcd")]);
  extra.writeUInt32LE(extra.length - 8, 4);
  const a = paraWavUnico(extra, "audio/wav");
  assert.equal(a.length, 44 + pcm.length); assert.equal(a.readUInt32LE(40), pcm.length); assert.equal(a.readUInt32LE(4), a.length - 8);
  const stream = Buffer.from(base); stream.writeUInt32LE(0xffffffff, 4); stream.writeUInt32LE(0xffffffff, 40);
  const b = paraWavUnico(stream, "audio/wav");
  assert.equal(b.length, 44 + pcm.length); assert.equal(b.readUInt32LE(40), pcm.length);
  assert.equal(lerWavPcm(b)!.pcm.length, pcm.length);
  assert.equal(paraWavUnico(Buffer.from("RIFFxxxxWAVEjunk"), "audio/wav").length, 16); // ilegível: devolve como está, sem segundo cabeçalho
});

// Conexão com o WhatsApp (funciona como um "WhatsApp Web" rodando no servidor).
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import fs from 'node:fs';
import pino from 'pino';

let sock = null;
let pronto = false;
let jaPediuCodigo = false; // pede o código só uma vez por execução
let aoReceber = null; // função chamada quando chega mensagem de texto
let grupoObservado = null; // grupo de rascunhos: mostra no Termux o que chega nele
let aoGuardar = null; // função que guarda mensagens de grupo na memória (histórico e novas)
let qrMostrado = false;
let quedasSemQR = 0;

/**
 * No WhatsApp, celulares brasileiros com DDD 31 ou maior costumam ser registrados
 * SEM o 9 extra (ex.: 55 85 9XXXX-XXXX vira 55 85 XXXX-XXXX).
 * Para não tirar o 9, coloque WHATSAPP_MANTER_9=sim no .env.
 */
function numeroParaWhatsApp(texto) {
  const n = String(texto || '').replace(/\D/g, '');
  const manter9 = /^s/i.test(process.env.WHATSAPP_MANTER_9 || '');
  if (!manter9 && n.length === 13 && n.startsWith('55') && Number(n.slice(2, 4)) >= 31 && n[4] === '9') {
    return n.slice(0, 4) + n.slice(5);
  }
  return n;
}

export function conectar() {
  return new Promise(async (resolve) => {
    const { state, saveCreds } = await useMultiFileAuthState('sessao-whatsapp');
    const { version } = await fetchLatestBaileysVersion();

    // MODO_QR=1 (comando "npm run religar"): conecta por QR Code como "computador",
    // para o WhatsApp mandar o histórico antigo dos grupos.
    const modoQR = process.env.MODO_QR === '1';
    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false,
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      ...(modoQR ? { browser: Browsers.macOS('Desktop') } : {}),
    });

    sock.ev.on('creds.update', saveCreds);

    // Histórico antigo (chega logo depois de conectar, quando o WhatsApp manda)
    sock.ev.on('messaging-history.set', ({ messages = [] }) => {
      let n = 0;
      for (const msg of messages) if (guardarNaMemoria(msg)) n++;
      if (n) console.log(`📚 Histórico: ${n} mensagens de grupo guardadas na memória.`);
    });

    // Mensagens que chegam (ex.: ela cola um link no grupo de rascunhos)
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      for (const msg of messages) guardarNaMemoria(msg);
      if (type !== 'notify' || !aoReceber) return;
      for (const msg of messages) {
        if (msg.key.fromMe) continue; // ignora o que o próprio robô mandou
        const texto = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
        if (grupoObservado && msg.key.remoteJid === grupoObservado) {
          if (texto) console.log(`\n📩 Mensagem no grupo: "${texto.slice(0, 40)}${texto.length > 40 ? '...' : ''}"`);
          else if (msg.messageStubType === 2 || !msg.message) {
            console.log('\n📩 Chegou uma mensagem no grupo, mas o robô não conseguiu ler (criptografia). Mande de novo em alguns segundos.');
          }
        }
        if (texto) Promise.resolve(aoReceber(msg.key.remoteJid, texto, msg)).catch((e) => console.log('Erro:', e.message));
      }
    });

    sock.ev.on('connection.update', async (u) => {
      const { connection, lastDisconnect, qr } = u;

      if (qr && !state.creds.registered && !state.creds.me) {
        const numero = numeroParaWhatsApp(process.env.WHATSAPP_NUMERO);
        if (numero && !modoQR && !jaPediuCodigo) {
          jaPediuCodigo = true;
          console.log(`📱 Pedindo código para o número ${numero}`);
          const codigo = await sock.requestPairingCode(numero);
          console.log('\n==============================================');
          console.log(`  CÓDIGO PARA CONECTAR O WHATSAPP:  ${codigo}`);
          console.log('==============================================');
          console.log('No celular: WhatsApp > Configurações > Aparelhos conectados >');
          console.log('Conectar um aparelho > "Conectar com número de telefone" e digite o código.');
          console.log('⚠️  Digite o código NO CELULAR do número do robô, não aqui no tablet.\n');
        } else if (!numero || modoQR) {
          qrMostrado = true;
          console.log('\nNo celular do robô: WhatsApp > Dispositivos conectados > Conectar um dispositivo,');
          console.log('e aponte a câmera para este QR Code:\n');
          qrcode.generate(qr, { small: true });
        }
      }

      if (connection === 'open') {
        pronto = true;
        console.log('✅ WhatsApp conectado!');
        resolve(sock);
      }

      if (connection === 'close') {
        pronto = false;
        const codigo = lastDisconnect?.error?.output?.statusCode;
        if (codigo === DisconnectReason.loggedOut) {
          // Limpa a conexão antiga para a próxima tentativa começar do zero
          fs.rmSync('sessao-whatsapp', { recursive: true, force: true });
          console.log('❌ O WhatsApp não aceitou a conexão (ou foi desconectado pelo celular).');
          console.log('   Já limpei a tentativa anterior. Rode o comando de novo para gerar um código novo.');
          process.exit(1);
        }
        console.log(`🔄 Conexão caiu (código ${codigo ?? '?'}), reconectando...`);
        // Se o modo QR ("computador") não for aceito, passa a usar o código de 8 letras
        if (modoQR && !qrMostrado && ++quedasSemQR >= 2) {
          process.env.MODO_QR = '0';
          fs.rmSync('sessao-whatsapp', { recursive: true, force: true });
          console.log('↪️  O modo QR não funcionou. Vou usar o código de 8 letras (o histórico também é pedido).');
        }
        setTimeout(() => conectar().then(resolve), 3000);
      }
    });
  });
}

/** Texto de uma mensagem (texto normal, ou legenda de foto/vídeo). */
function textoDe(msg) {
  const m = msg?.message || {};
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
}

function guardarNaMemoria(msg) {
  const chat = msg?.key?.remoteJid || '';
  if (!aoGuardar || !chat.endsWith('@g.us')) return false;
  const texto = textoDe(msg);
  if (!texto) return false;
  const ts = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0);
  return aoGuardar({ chat, id: msg.key.id, ts, texto });
}

/** Registra quem guarda as mensagens de grupo: fn({chat,id,ts,texto}) => true se guardou. */
export function aoGuardarMensagem(fn) { aoGuardar = fn; }

/** Ids dos grupos com esses nomes, só para LEITURA (não libera envio). */
export async function idsDosGrupos(nomes = []) {
  const alvos = nomes.map(limparNome).filter(Boolean);
  const grupos = Object.values(await sock.groupFetchAllParticipating());
  return grupos.filter((g) => alvos.some((a) => limparNome(g.subject).includes(a))).map((g) => g.id);
}

/** Deixa só letras e números (sem emoji, acento ou símbolo) para comparar nomes de grupo. */
function limparNome(t) {
  return String(t || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Acha o grupo pelo nome (ignora emoji, acento e maiúsculas).
 * Trava de segurança: o robô NUNCA posta nos grupos oficiais (lista em config.json > gruposProibidos).
 */
export async function acharGrupo(nome, gruposProibidos = []) {
  const proibidos = ['Alerta K-Beauty', ...gruposProibidos].map(limparNome).filter(Boolean);
  const ehProibido = (n) => proibidos.some((p) => limparNome(n).includes(p));
  if (ehProibido(nome)) {
    console.log(`⛔ "${nome}" é um grupo oficial. O robô só manda no grupo de rascunhos.`);
    return null;
  }
  const grupos = Object.values(await sock.groupFetchAllParticipating());
  const alvo = limparNome(nome);
  const achado =
    grupos.find((g) => limparNome(g.subject) === alvo) ||
    grupos.find((g) => limparNome(g.subject).startsWith(alvo));
  if (!achado || ehProibido(achado.subject)) {
    console.log(`\n⚠️  Não achei o grupo "${nome}". Seus grupos são:`);
    grupos.forEach((g) => console.log(`   - ${g.subject}`));
    console.log('Copie o nome para "grupoRascunhos" no config.json.\n');
    return null;
  }
  return achado.id;
}

/** Registra quem trata as mensagens recebidas: fn(chatId, texto, msgOriginal). */
export function aoReceberMensagem(fn, grupoId = null) { aoReceber = fn; grupoObservado = grupoId; }

export async function enviar(grupoId, texto, imagemUrl, responderA) {
  if (!pronto) throw new Error('WhatsApp não está conectado');
  if (imagemUrl) {
    try {
      return await sock.sendMessage(grupoId, { image: Buffer.isBuffer(imagemUrl) ? imagemUrl : { url: imagemUrl }, caption: texto }, responderA ? { quoted: responderA } : {});
    } catch {
      // se a imagem falhar, manda só o texto
    }
  }
  return await sock.sendMessage(grupoId, { text: texto }, responderA ? { quoted: responderA } : {});
}

/** Mensagem que ela respondeu (citou): devolve o texto e a foto, se houver. */
export async function mensagemCitada(msg) {
  const ctx = msg?.message?.extendedTextMessage?.contextInfo;
  const q = ctx?.quotedMessage;
  if (!q) return null;
  const texto = q.conversation || q.extendedTextMessage?.text || q.imageMessage?.caption || '';
  let imagem = null;
  if (q.imageMessage) {
    try {
      imagem = await downloadMediaMessage({ key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant }, message: { imageMessage: q.imageMessage } },
        'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
    } catch { imagem = null; }
  }
  return { texto, imagem };
}

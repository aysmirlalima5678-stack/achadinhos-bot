// Gera um token novo do Claude (claude setup-token) e grava sozinho no .env,
// sem precisar copiar o token à mão. Uso: npm run login
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV = path.join(RAIZ, '.env');
const LOG = path.join(os.tmpdir(), `claude-login-${process.pid}.log`);

export function extrairToken(bruto) {
  const texto = bruto
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')   // links e títulos
    .replace(/\x1b\[\d*G/g, ' ')                        // pulo de coluna = espaço
    .replace(/\x1b\[[0-9;?<>=]*[A-Za-z~]/g, '')         // cores e cursor
    .replace(/\x1b./g, '')
    .replace(/\r/g, '');
  const inicios = [...texto.matchAll(/sk-ant-oat\d\d-/g)];
  if (!inicios.length) return null;
  let i = inicios[inicios.length - 1].index;
  let token = '';
  while (i < texto.length) {
    const c = texto[i];
    if (/[A-Za-z0-9_-]/.test(c)) { token += c; i++; continue; }
    // O terminal pode quebrar o token em duas linhas: continua se o pedaço ainda está curto.
    if (c === '\n' && token.length < 108) {
      let j = i;
      while (j < texto.length && /[\n ]/.test(texto[j])) j++;
      // só junta se a linha seguinte for só a continuação do token (nada depois dela)
      const resto = texto.slice(j).match(/^[A-Za-z0-9_-]+(?=\n|$)/);
      if (resto && token.length + resto[0].length <= 120) { i = j; continue; }
    }
    break;
  }
  return token.length >= 60 ? token : null;
}

function testar(token) {
  const env = { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token };
  delete env.ANTHROPIC_API_KEY;
  const r = spawnSync('claude', ['-p', 'Responda só: ok', '--tools', '', '--no-session-persistence'],
    { env, cwd: os.tmpdir(), encoding: 'utf8', timeout: 120000 });
  return { ok: r.status === 0, saida: (r.stdout + r.stderr).trim().slice(0, 300) };
}

function gravar(token) {
  let linhas = fs.existsSync(ENV) ? fs.readFileSync(ENV, 'utf8').split('\n') : [];
  linhas = linhas.filter((l) => !/^\s*CLAUDE_CODE_OAUTH_TOKEN\s*=/.test(l));
  while (linhas.length && linhas[linhas.length - 1].trim() === '') linhas.pop();
  linhas.push(`CLAUDE_CODE_OAUTH_TOKEN=${token}`, '');
  fs.writeFileSync(ENV, linhas.join('\n'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log('🔐 Vou abrir o login do Claude. Abra o link, autorize e cole o código aqui.\n');
  const r = spawnSync('script', ['-q', '-c', 'claude setup-token', LOG], { stdio: 'inherit' });
  if (r.error) {
    console.log('❌ Não consegui abrir o login automático:', r.error.message);
    process.exit(1);
  }
  const bruto = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
  fs.rmSync(LOG, { force: true });
  const token = extrairToken(bruto);
  if (!token) {
    console.log('\n❌ Não achei o token na tela. Rode "npm run login" de novo e siga até o fim.');
    process.exit(1);
  }
  console.log(`\n🔎 Token capturado: ${token.slice(0, 13)}...${token.slice(-4)} (${token.length} caracteres). Testando...`);
  const t = testar(token);
  if (!t.ok) {
    console.log('❌ O Claude recusou esse token:', t.saida);
    console.log('Não mexi no .env. Tente "npm run login" de novo.');
    process.exit(1);
  }
  gravar(token);
  console.log('✅ Funcionou! Token salvo no .env. Agora ligue o robô com ./robo.sh');
}

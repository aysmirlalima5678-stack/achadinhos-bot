// Assistente do grupo de rascunhos: entende o que ela escreve e escolhe uma ação para o robô executar.
import { spawn } from 'node:child_process';
import os from 'node:os';
import { z } from 'zod';

export const ACOES = [
  'buscar_ofertas',   // fazer uma rodada de ofertas agora (pode limitar quantidade, loja ou tipo de produto)
  'buscar_produto',   // procurar um produto específico e mandar o rascunho do mais barato
  'ganhos',           // relatório de comissões (ontem ou hoje)
  'mudar_horarios',   // trocar os horários das rodadas automáticas
  'mudar_maximo',     // trocar o máximo de ofertas por rodada
  'adicionar_loja',   // adicionar loja autorizada (precisa de um link)
  'remover_loja',     // tirar uma loja autorizada
  'ver_config',       // mostrar horários, lojas e regras atuais
  'parar',            // interromper os envios em andamento
  'responder',        // só responder (dúvida, conversa, pergunta sobre produto/skincare)
];

const Interpretacao = z.object({
  acao: z.enum(ACOES),
  resposta: z.string().describe('Frase curta para ela, no tom dela (confirmação do que vai fazer, ou a resposta da pergunta)'),
  maximo: z.number().int().nullable().describe('Quantidade de ofertas pedida, se ela disse'),
  loja: z.string().nullable().describe('Nome da loja citada, se houver'),
  termo: z.string().nullable().describe('Produto ou tipo de produto citado (ex.: "protetor solar", "sérum da Anua")'),
  todasAsLojas: z.boolean().nullable().describe('true se ela pediu para procurar em qualquer loja, não só nas autorizadas'),
  horarios: z.array(z.string()).nullable().describe('Horários no formato HH:MM, para mudar_horarios'),
  link: z.string().nullable().describe('Link citado, para adicionar_loja'),
  qual: z.enum(['ontem', 'hoje']).nullable().describe('Para ganhos'),
});

function regras(config) {
  return `Você é o assistente do robô de ofertas de K-Beauty da Aysmirla, dentro do grupo de rascunhos "Crônicas da Milla"
no WhatsApp. Ela escreve do jeito dela (informal, às vezes com erros de digitação ou áudio transcrito). Entenda o pedido e
escolha UMA ação. Responda sempre em português, curto, simpático e direto.

Ações:
- buscar_ofertas: ela quer ofertas agora ("manda ofertas", "puxa uma rodada", "tem promoção boa?", "ofertas de protetor").
  Preencha maximo/loja/termo se ela disse.
- buscar_produto: ela quer UM produto específico ("procura o sérum da Anua mais barato", "acha o Relief Sun").
  termo = o produto. todasAsLojas = true só se ela disser "qualquer loja" / "em todas as lojas".
- ganhos: comissões, vendas, quanto ganhou. qual = "hoje" se ela falar de hoje; senão "ontem".
- mudar_horarios: trocar horários das rodadas automáticas. horarios = lista "HH:MM" (24h).
- mudar_maximo: trocar o máximo de ofertas por rodada. maximo = número.
- adicionar_loja: adicionar loja na lista autorizada. Precisa de link (de produto da loja ou da loja) e do nome.
- remover_loja: tirar loja da lista. loja = nome.
- ver_config: ela quer saber horários, lojas ou regras atuais.
- parar: interromper os envios.
- responder: qualquer outra coisa (dúvida sobre skincare/produto, conversa, como o robô funciona). Em "resposta",
  responda de verdade, sem inventar informações de produto que você não tem certeza.

Se o pedido for ambíguo, use "responder" e pergunte o que ela quer.
Campos que não se aplicam: null.

Situação atual do robô:
- Horários automáticos: ${config.horarios.join(', ')}
- Máximo por rodada: ${config.filtros.maximoPorRodada}
- Lojas autorizadas: ${config.lojas.map((l) => l.nome).join(', ')}`;
}

/** Pergunta ao Claude Code do tablet o que ela quer. Devolve o objeto da interpretação. */
export function interpretar(texto, config) {
  const { $schema, ...esquema } = z.toJSONSchema(Interpretacao);
  const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(esquema), '--system-prompt', regras(config),
    '--tools', '', '--no-session-persistence', '--model', config.modeloClaude];
  return new Promise((resolve, reject) => {
    const proc = spawn('claude', args, { cwd: os.tmpdir(), timeout: 3 * 60 * 1000 });
    let out = '', err = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', (e) => reject(new Error(`Claude Code não encontrado (${e.message})`)));
    proc.on('close', () => {
      try {
        const r = JSON.parse(out);
        if (r.is_error || !r.structured_output) return reject(new Error(String(r.result || r.subtype).slice(0, 300)));
        resolve(r.structured_output);
      } catch {
        reject(new Error((err || out || 'sem resposta').slice(0, 300)));
      }
    });
    proc.stdin.end(`Mensagem da Aysmirla no grupo: ${JSON.stringify(texto)}`);
  });
}

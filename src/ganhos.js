// Relatório de ganhos (comissões) da Shopee: "ganhos" no grupo de rascunhos.
// Usa o conversionReport da API de afiliados (pedidos feitos pelos seus links).
import { chamarApi } from './shopee.js';

const FUSO_OFFSET = 3 * 3600; // Brasília = UTC-3

const CAMPOS = `
  purchaseTime conversionId totalCommission
  orders { orderId orderStatus items { itemName qty itemPrice actualAmount itemTotalCommission displayItemStatus } }`;

/** Início (00:00) do dia em Brasília, em segundos, deslocado em `dias`. */
function inicioDoDia(dias = 0) {
  const agora = Math.floor(Date.now() / 1000) - FUSO_OFFSET;
  return agora - (agora % 86400) + FUSO_OFFSET + dias * 86400;
}

async function buscarConversoes(inicio, fim) {
  const nos = [];
  let scrollId = '';
  for (let pagina = 0; pagina < 20; pagina++) {
    const args = [`purchaseTimeStart: ${inicio}`, `purchaseTimeEnd: ${fim}`, 'limit: 500'];
    if (scrollId) args.push(`scrollId: ${JSON.stringify(scrollId)}`);
    const data = await chamarApi(`{ conversionReport(${args.join(', ')}) { nodes { ${CAMPOS} } pageInfo { hasNextPage scrollId } } }`);
    const rel = data?.conversionReport;
    nos.push(...(rel?.nodes || []));
    if (!rel?.pageInfo?.hasNextPage || !rel.pageInfo.scrollId) break;
    scrollId = rel.pageInfo.scrollId; // vale só ~30 s, por isso busca em seguida
  }
  return nos;
}

const reais = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Monta a mensagem de ganhos. qual = 'ontem' | 'hoje'. */
export async function relatorioGanhos(qual = 'ontem') {
  const inicio = qual === 'hoje' ? inicioDoDia(0) : inicioDoDia(-1);
  const fim = qual === 'hoje' ? Math.floor(Date.now() / 1000) : inicioDoDia(0) - 1;
  const nos = await buscarConversoes(inicio, fim);

  let comissao = 0, cancelada = 0, pedidos = 0, cancelados = 0, itens = 0, vendido = 0, naoPagos = 0, comissaoNaoPaga = 0;
  const status = {};
  const porProduto = {};
  for (const n of nos) {
    for (const o of n.orders || []) {
      pedidos++;
      const st = String(o.orderStatus || 'PENDING').toUpperCase();
      status[st] = (status[st] || 0) + 1;
      const cancel = st === 'CANCELLED';
      const naoPago = st === 'UNPAID'; // o painel da Shopee não conta pedido ainda não pago
      if (cancel) cancelados++;
      if (naoPago) naoPagos++;
      for (const it of o.items || []) {
        const c = Number(it.itemTotalCommission || 0);
        const q = Number(it.qty || 1);
        if (cancel) { cancelada += c; continue; }
        if (naoPago) { comissaoNaoPaga += c; continue; }
        comissao += c;
        itens += q;
        vendido += Number(it.actualAmount) > 0 ? Number(it.actualAmount) : Number(it.itemPrice || 0) * q;
        const nome = String(it.itemName || 'Produto').slice(0, 45);
        porProduto[nome] ??= { q: 0, c: 0 };
        porProduto[nome].q += q;
        porProduto[nome].c += c;
      }
    }
  }

  const dia = new Date((inicio - FUSO_OFFSET) * 1000 + FUSO_OFFSET * 1000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  if (!(pedidos - cancelados - naoPagos) && !naoPagos) return `📊 *Conversões de ${qual} (${dia})*\n\nNenhuma conversão pelos seus links ${qual === 'hoje' ? 'até agora' : 'nesse dia'}.`;

  const nomesStatus = { COMPLETED: '✅ Concluídos', PENDING: '⏳ Pendentes', UNPAID: '💳 Não pagos', CANCELLED: '❌ Cancelados' };
  const top = Object.entries(porProduto).sort((a, b) => b[1].c - a[1].c).slice(0, 5);
  return [
    `📊 *Conversões de ${qual} (${dia})*`,
    '',
    `💰 *Total de comissões: ${reais(comissao)}*`,
    `🧾 Valor dos pedidos: ${reais(vendido)}`,
    `🛒 Pedidos: ${pedidos - cancelados - naoPagos}`,
    ...(naoPagos ? [`💳 Aguardando pagamento: ${naoPagos} (+ ${reais(comissaoNaoPaga)} se forem pagos)`] : []),
    ...(cancelados ? [`❌ Cancelados: ${cancelados} (${reais(cancelada)} que não contam)`] : []),
    `📦 Itens vendidos: ${itens}`,
    '',
    Object.entries(status).filter(([k]) => k !== 'UNPAID' && k !== 'CANCELLED').map(([k, v]) => `${nomesStatus[k] || k}: ${v}`).join('\n'),
    '',
    '🏆 *Produtos que mais renderam:*',
    ...top.map(([nome, x], i) => `${i + 1}. ${nome} (${x.q}x) - ${reais(x.c)}`),
    '',
    '_Valores estimados: a Shopee confirma a comissão quando o pedido é concluído._',
  ].join('\n');
}

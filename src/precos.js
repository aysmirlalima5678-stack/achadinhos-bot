// Decisões de preço (sem internet): fica separado para poder ser testado.

const numeroBR = (t) => Number(String(t).replace(/\./g, '').replace(',', '.'));
const r2 = (v) => Math.round(v * 100) / 100;

/**
 * Referência para conferir o Pix: o preço do cartão da Shopee (anúncio de preço único)
 * ou o preço que ela já postou desse produto. O Pix tem que ficar perto dele:
 * muito mais barato = mini; mais caro = kit.
 */
export function referenciaDe(produto) {
  if (!produto.faixaPreco && produto.precoFinal > 0) return { valor: produto.precoFinal, min: 0.65, max: 1.05, origem: 'cartão da Shopee' };
  if (produto.precoPostado > 0) return { valor: produto.precoPostado, min: 0.6, max: 1.3, origem: 'preço que você já postou' };
  return null;
}

export const aceitarCom = (ref) => (ref ? (v) => v >= ref.valor * ref.min && v <= ref.valor * ref.max : null);

/**
 * Decide o preço a usar a partir do que o Chrome viu na página.
 * Devolve { pix, cartao, motivo, faixaPix? } — pix/cartao = 0 quando não dá para confiar.
 */
export function decidirPreco(produto, pg) {
  const ref = referenciaDe(produto);
  if (!pg) return { pix: 0, cartao: 0, motivo: 'a página não abriu no Chrome' };
  const aceitar = aceitarCom(ref);
  const cands = [];
  for (const v of pg.vistos?.length ? pg.vistos : [pg]) {
    if (v.pix) cands.push({ pix: v.pix, cartao: v.cartao || 0 });
    if (v.faixaPix) cands.push({ pix: v.faixaPix.min, cartao: v.faixaCartao?.min || 0 }, { pix: v.faixaPix.max, cartao: v.faixaCartao?.max || 0 });
  }
  if (ref) {
    const alvo = ref.valor * 0.9;
    const bom = cands.filter((c) => aceitar(c.pix)).sort((a, b) => Math.abs(a.pix - alvo) - Math.abs(b.pix - alvo))[0];
    if (bom) {
      const cartaoOk = bom.cartao >= bom.pix && bom.cartao <= ref.valor * 1.15;
      const cartao = cartaoOk ? bom.cartao : (!produto.faixaPreco ? produto.precoFinal : Math.max(bom.pix, ref.valor));
      return { pix: bom.pix, cartao: r2(cartao), motivo: `Pix ${bom.pix} perto do esperado (${ref.origem}: ${ref.valor})` };
    }
    if (cands.length) return { pix: 0, cartao: 0, motivo: `Pix da página (${cands.map((c) => c.pix).join(', ')}) longe do esperado (${ref.origem}: ${ref.valor}): parece mini/kit` };
    // Página sem Pix, só com preço do cartão
    if (pg.cartao && pg.cartao >= ref.valor * 0.9 && pg.cartao <= ref.valor * 1.15) return { pix: 0, cartao: pg.cartao, motivo: 'só o preço do cartão na página' };
    return { pix: 0, cartao: 0, motivo: 'não achei o preço do Pix na página' };
  }
  // Sem referência (anúncio com várias opções e ela nunca postou)
  if (!pg.faixa && pg.pix) return { pix: pg.pix, cartao: pg.cartao || 0, motivo: 'preço único na página (sem referência)' };
  if (pg.faixaPix) {
    return { pix: pg.faixaPix.min, cartao: pg.faixaCartao?.min || 0, motivo: 'faixa na página: usei o menor', faixaPix: pg.faixaPix };
  }
  return { pix: 0, cartao: 0, motivo: 'não achei o preço do Pix na página' };
}

/** Troca as linhas de preço (💰 e 💳) do rascunho. cartao = 0 mantém o do rascunho. */
export function trocarPrecosNoTexto(texto, vPix, vCartaoNovo) {
  const linhas = String(texto).split('\n');
  const i = linhas.findIndex((l) => /💰/.test(l));
  if (i < 0) return null;
  const valorDe = (l) => { const m = (l || '').match(/R\$\s*([\d.]+(?:,\d{1,2})?)/); return m ? numeroBR(m[1]) : 0; };
  const linhaCartao = linhas.findIndex((l) => /💳/.test(l));
  const cartaoAntes = linhaCartao >= 0 ? valorDe(linhas[linhaCartao]) : valorDe(linhas[i]);
  const vCartao = vCartaoNovo > 0 ? vCartaoNovo : cartaoAntes;
  const r = (v) => (Number.isInteger(v) ? `R$ ${v}` : `R$ ${v.toFixed(2).replace('.', ',')}`);
  const novas = vPix > 0 && vPix < vCartao
    ? [`💰 *Por: ${r(vPix)} no Pix* 🔥`, `💳 *${r(vCartao)} no cartão*`]
    : [`💰 *Por: ${r(vPix || vCartao)}* 🔥`];
  linhas.splice(i, linhaCartao === i + 1 ? 2 : 1, ...novas);
  return { texto: linhas.join('\n'), novas, vPix, vCartao };
}

export { numeroBR };

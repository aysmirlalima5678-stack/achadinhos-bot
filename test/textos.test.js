import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lerPrecosDoTexto } from '../src/navegador.js';
import { ehMini, precoDoAnuncio } from '../src/shopee.js';
import { parecenca } from '../src/redator.js';

test('página: Pix com cupom + cartão sem cupom', () => {
  const r = lerPrecosDoTexto('R$89,14 no Pix com cupom >\nou R$100,90 sem cupom em outros métodos de pagamento');
  assert.deepEqual([r.pix, r.cartao, r.faixa], [89.14, 100.9, false]);
});

test('página: só Pix com desconto', () => {
  const r = lerPrecosDoTexto('R$79,94 no Pix -77%\nOficial Beauty Of Joseon');
  assert.deepEqual([r.pix, r.cartao], [79.94, 0]);
});

test('página: "com cupom" sem dizer Pix e "ou R$" sem "sem cupom"', () => {
  const r = lerPrecosDoTexto('R$78,02 com cupom >\nou R$83,90\nCompre R$100 e ganhe 5% off');
  assert.deepEqual([r.pix, r.cartao], [78.02, 83.9]);
});

test('página: preço em destaque com riscado e desconto', () => {
  const r = lerPrecosDoTexto('R$47,90 R$92,00 -48%\nEm até 12x de R$7,55 com SParcelado');
  assert.deepEqual([r.pix, r.cartao], [0, 47.9]);
});

test('página: faixa de preços', () => {
  const r = lerPrecosDoTexto('R$52,90 - R$354,55 no Pix\nou R$56,00 - R$380,00 sem cupom');
  assert.equal(r.faixa, true);
  assert.equal(r.pix, 0);
  assert.deepEqual(r.faixaPix, { min: 52.9, max: 354.55 });
  assert.deepEqual(r.faixaCartao, { min: 56, max: 380 });
});

test('página: milhar e espaços', () => {
  const r = lerPrecosDoTexto('R$ 1.234,56 no Pix\nou R$\u00a01.300,00 sem cupom');
  assert.deepEqual([r.pix, r.cartao], [1234.56, 1300]);
});

test('página: sem preço', () => {
  const r = lerPrecosDoTexto('Toque no dinossauro para jogar\nDNS_PROBE_FINISHED_NO_INTERNET');
  assert.deepEqual([r.pix, r.cartao, r.faixa], [0, 0, false]);
});

test('mini pelo nome', () => {
  assert.equal(ehMini('Anua Heartleaf Toner Mini 40ml'), true);
  assert.equal(ehMini('COSRX Snail Mucin 5ml'), true);
  assert.equal(ehMini('Kit Amostras Sulwhasoo'), true);
  assert.equal(ehMini('SEOUL 1988 Eye Cream 10ml/30ml'), false);
  assert.equal(ehMini('Beauty Of Joseon Clear Rice Sun Cream Aqua Fresh 50ml'), false);
  assert.equal(ehMini('Dr.Althea Rapid Hypochlorous Acid Rescue Mist'), false);
});

test('preço do anúncio: sempre o menor; marca faixa só com diferença real', () => {
  assert.deepEqual(precoDoAnuncio({ priceMin: 79.94, priceMax: 354.55 }), { preco: 79.94, faixa: { min: 79.94, max: 354.55 } });
  assert.deepEqual(precoDoAnuncio({ priceMin: 77.5, priceMax: 77.5 }), { preco: 77.5, faixa: null });
  assert.deepEqual(precoDoAnuncio({ priceMin: 100, priceMax: 110 }), { preco: 100, faixa: null });
  assert.deepEqual(precoDoAnuncio({ priceMin: 0, priceMax: 50 }), { preco: 50, faixa: null });
});

test('trava texto x link: nomes diferentes não passam', () => {
  assert.equal(parecenca('Dr.Althea Rapid Hypochlorous Acid Rescue Mist', 'SKIN1004 Madagascar Tone Brightening Capsule Ampoule 30ml, 50ml, 100ml'), 0);
  assert.ok(parecenca('Dr.Althea Rapid Hypochlorous Acid Rescue Mist', '[Dr.Althea] Rapid Hypochlorous Acid Rescue Mist 100ml') >= 0.9);
  assert.ok(parecenca('Beauty of Joseon Relief Sun Aqua-Fresh: Rice + B5 50ml', 'Beauty Of Joseon Clear Rice Sun Cream Aqua Fresh 50ml') >= 0.6);
  assert.equal(parecenca('', 'x'), 0);
});

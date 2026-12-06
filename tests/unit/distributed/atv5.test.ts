import Fastify from 'fastify';
import { instrumentar } from '../../../src/distributed/telemetry';
import { sustentado } from '../../../src/distributed/governance';

it('reinicia a janela de governança quando uma amostra fica abaixo do limiar', () => {
  const state = { since: {}, cooldown: {}, policy: { version: 0, rapido: false, ttl: 60000 } };
  expect(sustentado(state, 'cpu', true, 600000, 0)).toBe(false);
  expect(sustentado(state, 'cpu', true, 600000, 599999)).toBe(false);
  expect(sustentado(state, 'cpu', false, 600000, 600000)).toBe(false);
  expect(sustentado(state, 'cpu', true, 600000, 610000)).toBe(false);
  expect(sustentado(state, 'cpu', true, 600000, 1210000)).toBe(true);
});

it('expõe métricas por rota sem colocar identificadores na série', async () => {
  const app = Fastify();
  instrumentar(app);
  app.get('/projetos/:id', async () => ({ ok: true }));
  const r = await app.inject('/projetos/projeto-unico');
  expect(r.headers['x-correlation-id']).toBeTruthy();
  const m = await app.inject('/metrics');
  expect(m.headers['content-type']).toMatch(/text\/plain/);
  expect(m.body).toMatch(/cinebridge_http_seconds_count\{method="GET",route="\/projetos\/:id",status="200"\} 1/);
  expect(m.body).toContain('nodejs_heap_size_used_bytes');
  expect(m.body).not.toContain('projeto-unico');
  await app.close();
});

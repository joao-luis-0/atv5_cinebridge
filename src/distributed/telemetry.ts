import { readFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { NodeTracerProvider, BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-node';
import { Resource } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import pino from 'pino';
import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from 'prom-client';
import type { Store } from './store';

export const role = process.env.SERVICE_NAME ?? 'cinebridge-api';
export const loggerOptions = { base: { service: role }, timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label: string) => ({ level: label }) },
  mixin: () => ({ correlation_id: trace.getActiveSpan()?.spanContext().traceId ?? null }) };
export const log = pino(loggerOptions);
export const registry = new Registry();
collectDefaultMetrics({ register: registry });
const http = new Histogram({ name: 'cinebridge_http_seconds', help: 'Duração HTTP por rota', labelNames: ['method','route','status'], registers: [registry], buckets: [.01,.05,.1,.25,.5,1,2,3,5,10,20] });
const payload = new Histogram({ name: 'cinebridge_payload_bytes', help: 'Tamanho declarado de entrada HTTP', labelNames: ['route'], registers: [registry], buckets: [0,128,512,2048,8192,32768,131072] });
export const algoritmo = new Histogram({ name: 'cinebridge_algoritmo_seconds', help: 'Execução observada do recomendador', labelNames: ['estrategia'], registers: [registry], buckets: [.01,.05,.1,.25,.5,1,2,3,5,10,20] });
export const recomendacoes = new Counter({ name: 'cinebridge_recomendacoes_total', help: 'Recomendações persistidas', labelNames: ['estrategia','valida'], registers: [registry] });
export const cache = new Counter({ name: 'cinebridge_cache_total', help: 'Consultas ao cache', labelNames: ['resultado'], registers: [registry] });
cache.labels('hit').inc(0);
cache.labels('miss').inc(0);
export const entrega = new Counter({ name: 'cinebridge_entregas_total', help: 'Tentativas de entrega por canal', labelNames: ['canal','resultado'], registers: [registry] });

// Os gateways de console das etapas anteriores também passam a emitir JSON.
export function estruturarConsole(): void {
  for (const [metodo,nivel] of [['log','info'],['info','info'],['warn','warn'],['error','error']] as const) {
    console[metodo] = (msg: unknown, ...detalhes: unknown[]) =>
      log[nivel]({ detalhes }, typeof msg === 'string' ? msg : String(msg));
  }
}

export function iniciarTracing() {
  const url = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if (!url) return undefined;
  let sampler = new TraceIdRatioBasedSampler(1);
  const timer = setInterval(() => {
    void readFile('/state/trace-rate', 'utf8').then(value => {
      const ratio = Number(value);
      if (ratio > 0 && ratio <= 1) sampler = new TraceIdRatioBasedSampler(ratio);
    }).catch(() => undefined);
  }, 10_000);
  timer.unref();
  const sdk = new NodeTracerProvider({ resource: new Resource({ 'service.name': role }), sampler: new ParentBasedSampler({ root: {
    shouldSample: (_context, traceId) => sampler.shouldSample(_context, traceId),
    toString: () => 'CinebridgeDynamicSampler'
  } }) });
  sdk.addSpanProcessor(new BatchSpanProcessor(new OTLPTraceExporter({ url })));
  sdk.register();
  return sdk;
}

export function carrier(): Record<string,string> {
  const headers: Record<string,string> = {};
  propagation.inject(context.active(), headers);
  return headers;
}
export async function span<T>(nome: string, kind: SpanKind, action: () => Promise<T>, headers?: Record<string, unknown>): Promise<T> {
  const parent = headers ? propagation.extract(ROOT_CONTEXT, headers) : context.active();
  return trace.getTracer('cinebridge').startActiveSpan(nome, { kind }, parent, async s => {
    try { return await action(); }
    catch (e) { s.setStatus({ code: SpanStatusCode.ERROR }); if (e instanceof Error) s.recordException(e); throw e; }
    finally { s.end(); }
  });
}

export function instrumentar(app: FastifyInstance, store?: Store): void {
  const requests = new WeakMap<FastifyRequest, { start: bigint; id: string; span: ReturnType<ReturnType<typeof trace.getTracer>['startSpan']> }>();
  app.addHook('onRequest', (req, reply, done) => {
    const route = req.routeOptions.url ?? 'desconhecida';
    if (route === '/metrics' || route === '/health') return done();
    const parent = propagation.extract(ROOT_CONTEXT, req.headers);
    const s = trace.getTracer('cinebridge').startSpan(req.method + ' ' + route, { kind: SpanKind.SERVER }, parent);
    const id = s.spanContext().traceId.replace(/^0+$/, '') || randomUUID();
    requests.set(req, { start: process.hrtime.bigint(), id, span: s });
    reply.header('x-correlation-id', id);
    context.with(trace.setSpan(parent, s), done);
  });
  app.addHook('onResponse', async (req, reply) => {
    const entry = requests.get(req);
    if (!entry) return;
    const route = req.routeOptions.url ?? 'desconhecida';
    const seconds = Number(process.hrtime.bigint() - entry.start) / 1e9;
    http.labels(req.method, route, String(reply.statusCode)).observe(seconds);
    const bytes = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(bytes) && bytes >= 0) payload.labels(route).observe(bytes);
    entry.span.setAttribute('http.response.status_code', reply.statusCode);
    if (reply.statusCode >= 500) entry.span.setStatus({ code: SpanStatusCode.ERROR });
    entry.span.end();
    log[reply.statusCode >= 500 ? 'error' : 'info']({ correlation_id: entry.id, route, method: req.method, status: reply.statusCode, seconds }, 'Resposta HTTP');
  });
  if (store && role === 'cinebridge-profissionais') {
    new Gauge({ name: 'cinebridge_profissionais', help: 'Profissionais cadastrados', registers: [registry],
      async collect() { const r = await store.pool.query('SELECT count(*) AS total FROM documentos'); this.set(Number(r.rows[0].total)); } });
    new Gauge({ name: 'cinebridge_especialidades', help: 'Profissionais por especialidade', labelNames: ['especialidade'], registers: [registry],
      async collect() { const r = await store.pool.query("SELECT e AS nome, count(DISTINCT id) AS total FROM documentos CROSS JOIN LATERAL jsonb_array_elements_text(dados->'especialidades') e GROUP BY e"); this.reset(); for (const row of r.rows) this.labels(row.nome).set(Number(row.total)); } });
  }
  if (store && role === 'cinebridge-projetos') {
    new Gauge({ name: 'cinebridge_projetos', help: 'Projetos por gênero e status', labelNames: ['genero','status'], registers: [registry],
      async collect() { const r = await store.pool.query("SELECT left(lower(dados->'projeto'->>'genero'),50) AS genero, dados->>'status' AS status, count(*) AS total FROM documentos GROUP BY 1,2"); this.reset(); for (const row of r.rows) this.labels(row.genero ?? 'outros',row.status).set(Number(row.total)); } });
    new Gauge({ name: 'cinebridge_convites', help: 'Convites persistidos por status', labelNames: ['status'], registers: [registry],
      async collect() { const r = await store.pool.query("SELECT c->>'status' AS status,count(*) AS total FROM documentos CROSS JOIN LATERAL jsonb_array_elements(dados->'convites') c GROUP BY 1"); this.reset(); for (const row of r.rows) this.labels(row.status).set(Number(row.total)); } });
    for (const [name,help,sql] of [
      ['cinebridge_receita_potencial','Soma dos orçamentos em aberto (estimativa bruta em BRL)',"SELECT coalesce(sum((dados->'projeto'->>'orcamentoTotal')::numeric),0) AS total FROM documentos WHERE dados->>'status' <> 'FINALIZADO'"],
      ['cinebridge_formacao_media_seconds','Tempo médio até aceitar todos os convites de um projeto, desde a criação',"SELECT coalesce(avg(extract(epoch FROM ((SELECT max((c->>'aceitoEm')::timestamptz) FROM jsonb_array_elements(dados->'convites') c) - (dados->>'criadoEm')::timestamptz))),0) AS total FROM documentos WHERE jsonb_array_length(coalesce(dados->'convites','[]')) > 0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(dados->'convites') c WHERE c->>'aceitoEm' IS NULL)"]
    ]) new Gauge({ name, help, registers: [registry], async collect() { const r = await store.pool.query(sql); this.set(Number(r.rows[0].total)); } });
  }
  app.get('/metrics', async (_, reply) => reply.type(registry.contentType).send(await registry.metrics()));
}

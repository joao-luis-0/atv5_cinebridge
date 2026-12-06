import { CacheDecorator } from '../application/decorators/recomendacao-decorators';
import { ComporEquipeService } from '../application/compor-equipe.service';
import type { ComporEquipeRequestDTO } from '../application/dto/compor-equipe.dto';
import { TipoEstrategiaRecomendacao } from '../domain/entities/enums';
import { algoritmo, cache, log } from './telemetry';
import type { Bus } from './bus';
import type { Store } from './store';

export interface Policy { version: number; rapido: boolean; ttl: number }
export const initial: Policy = { version: 0, rapido: false, ttl: 60_000 };
export const configQueue = 'governanca-configuracao';

export class Recomendador {
  private readonly service = new ComporEquipeService();
  private cache?: CacheDecorator;
  private ttl?: number;
  constructor(private readonly store: Store) {}
  async executar(input: ComporEquipeRequestDTO) {
    const policy: Policy = process.env.GOVERNANCA_ATIVA === '1'
      ? (await this.store.pool.query('SELECT policy FROM governanca_config WHERE id=1')).rows[0]?.policy ?? initial
      : initial;
    const usarCache = input.decoradores?.includes('cache') ?? (process.env.GOVERNANCA_ATIVA === '1');
    if (input.decoradores && new Set(input.decoradores).size !== input.decoradores.length) throw new Error('Configuração de decoradores inválida.');
    const request = { ...input, estrategia: input.estrategia ?? (policy.rapido ? TipoEstrategiaRecomendacao.ORCAMENTO_REDUZIDO : undefined),
      decoradores: input.decoradores?.filter(d => d !== 'cache') };
    if (!usarCache) return this.calcular(request);
    if (!this.cache || this.ttl !== policy.ttl) {
      this.ttl = policy.ttl;
      this.cache = new CacheDecorator({ recomendar: r => this.calcular(r) }, policy.ttl);
    }
    const instancia = this.cache;
    const anteriores = instancia.acertos;
    const resultado = instancia.recomendar(request);
    cache.labels(instancia.acertos > anteriores ? 'hit' : 'miss').inc();
    return resultado;
  }
  private async calcular(request: ComporEquipeRequestDTO) {
    const start = process.hrtime.bigint();
    const resultado = await this.service.executar(request);
    algoritmo.labels(resultado.recomendacao.estrategiaUtilizada).observe(Number(process.hrtime.bigint() - start) / 1e9);
    return resultado;
  }
}
export async function receberPolitica(store: Store, bus: Bus): Promise<void> {
  await store.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(40406)');
    await c.query('CREATE TABLE IF NOT EXISTS governanca_config (id INT PRIMARY KEY, version BIGINT NOT NULL, policy JSONB NOT NULL)');
  });
  await bus.consume(configQueue, async dado => {
    const p = dado as Policy;
    if (!Number.isSafeInteger(p.version) || typeof p.rapido !== 'boolean' || !Number.isInteger(p.ttl) || p.ttl < 15_000 || p.ttl > 300_000) {
      throw new Error('Política de governança inválida');
    }
    const result = await store.pool.query('INSERT INTO governanca_config VALUES (1,$1,$2) ON CONFLICT(id) DO UPDATE SET version=EXCLUDED.version, policy=EXCLUDED.policy WHERE governanca_config.version < EXCLUDED.version', [p.version, JSON.stringify(p)]);
    if (result.rowCount) log.info({ p }, 'Política aplicada');
  });
}

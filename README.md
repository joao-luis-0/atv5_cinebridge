# Cinebridge — Atividade V

Sistema distribuído para recomendação e composição de equipes, com comunicação assíncrona, governança e observabilidade.

## Tecnologias

- Node.js e TypeScript
- Docker e Docker Compose
- PostgreSQL
- RabbitMQ
- Fastify
- Prometheus e Grafana
- Loki e Grafana Alloy
- Jaeger

## Arquitetura

O projeto é composto por:

- **API:** disponibiliza os endpoints da aplicação.
- **Profissionais:** gerencia os dados dos profissionais.
- **Projetos:** gerencia os projetos.
- **Notificações:** processa notificações e eventos.
- **Governança:** monitora os serviços e gerencia o escalonamento.
- **Gateway:** centraliza o acesso aos serviços.
- **Infraestrutura:** PostgreSQL, RabbitMQ e ferramentas de observabilidade.

## Como executar

Requisitos: Docker Desktop e Docker Compose.

1. Clone o repositório:

```bash
git clone https://github.com/joao-luis-0/atv5_cinebridge.git
cd atv5_cinebridge
```

2. Crie o arquivo de ambiente:

```bash
cp .env.example .env
```

3. Inicie os serviços:

```bash
docker compose up -d --build
```

4. Confira os containers:

```bash
docker compose ps
```

## Acessos locais

| Serviço | Endereço |
|---|---|
| Gateway / API | http://localhost:3000 |
| Grafana | http://localhost:3100 |
| Prometheus | http://localhost:9090 |
| Jaeger | http://localhost:16686 |
| RabbitMQ Management | http://localhost:15672 |

Os serviços publicados pelo Docker Compose utilizam `127.0.0.1`, restringindo o acesso às interfaces locais do computador.

## Observabilidade

O projeto utiliza:

- **Prometheus:** coleta de métricas.
- **Grafana:** visualização de indicadores e dashboards.
- **Loki:** armazenamento e consulta de logs.
- **Alloy:** coleta e encaminhamento de telemetria.
- **Jaeger:** visualização de rastreamento distribuído.

## Testes

Para executar os testes:

```bash
npm install
npm test
```

## Encerramento

Para parar os containers:

```bash
docker compose down
```

Os volumes persistentes são mantidos com esse comando.

## Observação

As credenciais presentes nos arquivos `.env.example` são destinadas exclusivamente ao ambiente acadêmico e de demonstração. Não devem ser reutilizadas em produção.

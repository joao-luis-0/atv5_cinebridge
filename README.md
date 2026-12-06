# Cinebridge — Atividade V

A Atividade V acrescenta observabilidade e governança ao Cinebridge. Os quatro microsserviços expõem métricas Prometheus em `/metrics`, escrevem logs JSON com Pino e propagam o contexto OpenTelemetry via HTTP, RabbitMQ e outbox. A governança consulta métricas reais e publica ajustes pelo RabbitMQ.

## Rodar no Windows ou Ubuntu

Abra o Docker Desktop com containers Linux no Windows, ou use Docker Engine com Compose v2 no Ubuntu. Abra o terminal na pasta que contém o `docker-compose.yml`.

Se estiver usando os containers da Atividade IV na mesma máquina, pare-os na pasta antiga com `docker compose down` antes de subir a Atividade V. Assim, as portas antigas ficam livres e os volumes são preservados.

```sh
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
```

A primeira execução baixa as imagens e compila o TypeScript. Os serviços web ficam vinculados ao endereço local `127.0.0.1`. O gateway encaminha requisições aos serviços e suas réplicas pela rede interna do Docker. Para executar pelo Compose, basta o Docker.

| Serviço | Endereço |
| --- | --- |
| Health da API | [http://127.0.0.1:3000/health](http://127.0.0.1:3000/health) |
| Métricas da API | [http://127.0.0.1:3000/metrics](http://127.0.0.1:3000/metrics) |
| Profissionais, projetos e notificações | Portas 3001, 3002 e 3003 |
| Grafana | [http://127.0.0.1:3100](http://127.0.0.1:3100), `admin/admin` no primeiro acesso |
| Prometheus | [http://127.0.0.1:9090/targets](http://127.0.0.1:9090/targets) |
| Jaeger | [http://127.0.0.1:16686](http://127.0.0.1:16686) |
| RabbitMQ | [http://127.0.0.1:15672](http://127.0.0.1:15672), `guest/guest` na configuração de exemplo |

Alloy lê os logs do Docker e envia ao Loki. Prometheus, Grafana, Loki, Jaeger, Alloy e governança usam volumes persistentes. A coleta das métricas do RabbitMQ usa o plugin `rabbitmq_prometheus`. As interfaces e as credenciais padrão se destinam ao ambiente local. Alloy e governança acessam o socket do Docker, que deve ficar restrito à máquina de desenvolvimento. Use `SCALE_ENABLED=0` no `.env` para desativar ações de escalonamento.

## Testar e demonstrar

```sh
docker compose exec -e SMOKE_IN_DOCKER=1 cinebridge-api node scripts/smoke-atv4.js
```

O teste cria dados de exemplo, consulta profissionais via RabbitMQ, gera uma recomendação, registra e finaliza o projeto, aceita um convite e verifica as notificações. A saída esperada é `ATVIV OK`. Execute algumas vezes e aguarde dois ciclos de coleta para popular as séries do Prometheus.

1. Abra **Targets** no Prometheus. Verifique os quatro serviços, a governança e o RabbitMQ.
2. No Grafana, abra a pasta **Cinebridge** e consulte **Saúde Operacional**, **Inteligência de Negócio** e **Evolução Dinâmica**.
3. No **Explore** do Grafana, selecione Loki e execute `{service="cinebridge-api"} | json`. Abra o link **Trace** de uma resposta HTTP para encontrar o mesmo ID no Jaeger. No Jaeger também é possível escolher o serviço `cinebridge-api` e procurar pela operação `POST /recomendacoes`.
4. Use `docker compose logs -f cinebridge-governanca` para acompanhar as decisões automáticas.

O tempo de formação de equipe vai da criação do projeto ao último aceite quando todos os convites foram aceitos e possuem data registrada. Receita potencial é uma estimativa que soma os orçamentos de projetos em aberto. A validação por estratégia mede conformidade com as regras internas do domínio.

## Regras de governança

| Indicador | Ação automática |
| --- | --- |
| Latência média do algoritmo principal acima de 2 s por 5 min | Publica uma política para usar `ORCAMENTO_REDUZIDO` nas novas requisições sem estratégia explícita. |
| Acertos de cache abaixo de 30% | Aumenta o TTL em 30 s, até 5 min. |
| Acertos de cache acima de 80% | Reduz o TTL em 15 s, até o mínimo de 15 s. |
| CPU média de um serviço acima de 70% por 10 min | Cria até uma réplica extra pela API local do Docker. O gateway e o Prometheus descobrem o novo IP pelo DNS. |
| CPU média abaixo de 30% por 1 min | Encerra e remove apenas as réplicas criadas pela governança. |
| Volume de traces acima de 512 MiB | Reduz para 10% a amostragem de novos traces, voltando a 100% quando o tamanho cai abaixo do limiar. |

O cache usa TTL padrão de 60 s. A governança exige ao menos cinco consultas ao cache na janela de cinco minutos e aguarda dois minutos entre mudanças de TTL. O PostgreSQL da API armazena a versão da política para aplicação consistente entre réplicas.

O Docker rotaciona e compacta os arquivos de log por tamanho, com até três arquivos de 10 MiB por serviço. Loki retém logs por sete dias. Jaeger persiste os traces em Badger, com retenção de 72 h e manutenção a cada cinco minutos. A governança ajusta a amostragem por ocupação, enquanto o Badger administra a compactação interna.

Para demonstrar a regra de troca de estratégia com carga de laboratório, copie `.env.example` para `.env` e ajuste `GOV_LATENCY_WINDOW_SECONDS` e `GOV_LATENCY_SECONDS`. Gere recomendações variadas, sem enviar `estrategia` no JSON, para produzir amostras do algoritmo. Use as configurações padrão para validar os limiares do enunciado.

## Testes de desenvolvimento e encerramento

Com Node.js 18 ou superior, rode:

```sh
npm ci
npm run build
npm test -- --runInBand
```

As réplicas extras são criadas pela governança fora do Compose. Para encerrar o ambiente, pare primeiro a governança e remova as réplicas identificadas pelo projeto, caso existam.

No PowerShell:

```powershell
docker compose stop cinebridge-governanca
docker ps -aq --filter "label=cinebridge.replica=cinebridge" | ForEach-Object { docker stop $_; docker rm $_ }
docker compose down
```

No Ubuntu:

```sh
docker compose stop cinebridge-governanca
docker ps -aq --filter 'label=cinebridge.replica=cinebridge' | xargs -r docker stop
docker ps -aq --filter 'label=cinebridge.replica=cinebridge' | xargs -r docker rm
docker compose down
```

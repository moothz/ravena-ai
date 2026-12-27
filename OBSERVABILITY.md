# Observabilidade (OpenTelemetry)

Traces, métricas RED e correlação de logs para o ecossistema Ravena: **ravena-ai**, **waifuletes** e **jardim-das-sombras**. Um trace atravessa os serviços (ex.: `!mu-roll` no Telegram → ravena → waifuletes → Postgres/Redis → ravena). O objetivo é responder rápido **onde está o tempo** e **por que falhou**.

- **Desligado por padrão.** Sem `OTEL_EXPORTER_OTLP_ENDPOINT`, nenhum pacote do SDK é carregado e nada muda.
- **Falha do backend nunca derruba o bot.** O export é assíncrono, a fila é limitada (o excedente é descartado) e o timeout é de 10 s.

## 0. Implantação no servidor (passo a passo)

Resumo do que é preciso para ligar no servidor. Os detalhes estão nas seções seguintes.

1. **Atualizar os 3 repositórios** (ravena-ai, waifuletes, jardim-das-sombras) com a branch de telemetria. Sem as variáveis abaixo nada muda: a telemetria vem desligada.
2. **Configurar a stack** (no repo ravena-ai):
   ```bash
   cp observability/.env.example observability/.env
   # editar: GRAFANA_ADMIN_PASSWORD=<openssl rand -base64 24>
   #         OTEL_BIND_ADDR=172.17.0.1      (conferir com: ip -4 addr show docker0)
   docker compose -f observability/docker-compose.yml up -d
   ```
3. **Conferir que nada ficou exposto:** `ss -ltnp | grep -E ':(4318|16686|3001|9091)\b'` deve mostrar só `127.0.0.1` e `172.17.0.1`. Nunca `0.0.0.0` nem `*`.
4. **Ligar em cada serviço**, no `.env` de cada repo:

   | Repo | Variável | Recriar |
   |---|---|---|
   | ravena-ai | `OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:4318` | `docker compose up -d --build ravena-ai` |
   | waifuletes | `OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:4318` | `docker compose up -d --build api` |
   | jardim-das-sombras | `OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:4318` | `docker compose up -d --build api` |

   Opcionais: `OTEL_SERVICE_NAME`, `OTEL_DEPLOYMENT_ENVIRONMENT`, `OTEL_LOG_LEVEL` (tabelas abaixo e no `OBSERVABILITY.md` de cada repo). A ordem entre os serviços não importa.
5. **Validar:**
   - o log de cada serviço mostra `[otel] telemetria ligada → …`;
   - de dentro de um container, o collector responde: `docker exec ravena-ai node -e "fetch('http://host.docker.internal:4318/v1/traces',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(r=>console.log(r.status))"` deve imprimir `200`;
   - por túnel SSH (seção 4), o Jaeger lista `ravena-ai`, `waifuletes` e `jardim-das-sombras` depois de alguns comandos.
6. **Painéis novos numa stack que já roda** (botões de moeda, Uso de LLM, provedor do LLM): `docker compose -f observability/docker-compose.yml up -d grafana otel-collector` recria os dois com a lista de plugins e a dimensão `gen_ai.provider.name` novas. O plugin `volkovlabs-variable-panel` baixa em segundo plano (precisa de acesso a grafana.com na subida; sem ele os botões mostram "plugin não encontrado" e a lista Moedas do topo continua valendo). Conferir: `docker logs obs-grafana 2>&1 | grep -i volkovlabs`.
7. **Desligar (rollback):** apagar `OTEL_EXPORTER_OTLP_ENDPOINT` do `.env` do serviço e recriar o container. Para apagar os dados guardados: `docker compose -f observability/docker-compose.yml down -v`.

## 1. Subir o backend

```bash
cp observability/.env.example observability/.env   # defina GRAFANA_ADMIN_PASSWORD (e OTEL_BIND_ADDR no Linux)
docker compose -f observability/docker-compose.yml up -d
```

| Componente | Para quê | Endereço no host |
|---|---|---|
| `obs-otel-collector` | Recebe OTLP dos serviços, mascara segredos e gera métricas RED (spanmetrics) | `${OTEL_BIND_ADDR}:4318` (OTLP/HTTP), padrão `127.0.0.1` |
| `obs-jaeger` (Jaeger v2 + Badger) | Armazena e mostra traces: busca, critical path, aba **Monitor**. **Sem login** | `127.0.0.1:16686` |
| `obs-prometheus` | Métricas RED e de runtime (sem IDs de usuário) | `127.0.0.1:9091` |
| `obs-grafana` | Dashboard **Ravena — RED e gargalos** (pasta Ravena). Login obrigatório, sem anônimo | `127.0.0.1:3001` |

Variáveis em `observability/.env` (modelo em `observability/.env.example`; o `.env` fica fora do git):

| Variável | Padrão | Efeito |
|---|---|---|
| `GRAFANA_ADMIN_PASSWORD` | **obrigatória** | Senha do admin do Grafana. O compose não sobe sem ela. Só vale na criação do volume `grafana-data`; para trocar depois: `docker exec obs-grafana grafana cli admin reset-admin-password <nova>` |
| `GRAFANA_ADMIN_USER` | `admin` | Usuário admin do Grafana |
| `OTEL_BIND_ADDR` | `127.0.0.1` | Interface da 4318. No **Linux nativo use `172.17.0.1`** (ver Rede) |
| `JAEGER_RETENTION` | `168h` | TTL dos traces no Badger (é por quanto tempo os IDs ficam guardados) |
| `PROMETHEUS_RETENTION` / `PROMETHEUS_RETENTION_SIZE` | `15d` / `2GB` | Retenção das métricas |
| `PROMETHEUS_PORT` | `9091` | Porta do Prometheus no host (a 9090 é usada pelo cobalt) |
| `ECONOMY_ANALYTICS_DIR_HOST` | `../data/economia` | Diretório no host onde a ravena-ai publica o `analytics.db` do painel da economia (montado só-leitura no Grafana; ver abaixo) |

**Painel da economia** (dashboard **Ravena — Economia**, fonte `Economia (SQLite)`, plugins `frser-sqlite-datasource` 4.0.6 e `volkovlabs-variable-panel` 5.2.0 — botões de moeda — instalados em segundo plano via `GF_PLUGINS_PREINSTALL`; com `_SYNC`, uma falha de download derruba a subida do Grafana 13.2.6). A ravena-ai (`ECONOMY_ANALYTICS_ENABLED=true`, `.env.example` seção 14; não roda com `DISABLE_ACTIVITY=true`) carrega uma vez cerca de 1 minuto depois da subida (`ECONOMY_ANALYTICS_START_DELAY_MS`, padrão 60000; `ECONOMY_ANALYTICS_RUN_ON_START=false` desliga) e depois de hora em hora (minuto 5), num banco de trabalho fora de `data/sqlites` (o backup e o `!sa` varrem essa pasta) e, ao fim de cada rodada, publica um retrato com a API de backup do SQLite (`db.backup`, assíncrona) num temporário + `journal_mode=DELETE` + rename atômico em `data/economia/analytics.db` (temporário `.analytics.db.tmp-*` que sobrou de publicação interrompida é apagado na seguinte). A carga roda num **`worker_threads` próprio** (`EconomyAnalyticsWorkerHost` sobe `EconomyAnalyticsWorker.js`): leitura do `bank.db`, cálculo e publicação ficam fora da thread que atende o WhatsApp; a thread principal só guarda um proxy (estado, rodar agora) e, no encerramento, pede parada e espera no máximo 3 s antes de `terminate()`. Se o worker cair, sobe de novo em 60 s. Os scripts usam o serviço direto, sem worker. Logs do worker vão para o mesmo `logs/<data>-economy-analytics.log`; os spans do worker saem pelo mesmo bootstrap OpenTelemetry (no worker só traces e a instrumentação do `fetch`, sem métricas, para não duplicar as séries do bot). Permissão do retrato: `0640` quando o arquivo sai com grupo 0 (ravena como root no contêiner; o Grafana oficial roda como uid 472 **grupo 0**), senão `0644` (ravena fora do Docker, como usuário comum). O Grafana monta só esse diretório, só-leitura, e abre com `mode=ro&immutable=1`. Se o diretório não existir no `up`, o Docker cria (dono root; a ravena roda como root no contêiner e escreve nele) e o painel fica sem dados até a primeira carga. Totais por moeda, motivo e hora, retratos de saldo e faixas (quintos), sem anular faixas pequenas: é moeda de jogo, sem valor financeiro, e identificar jogadores é aceito.

**Ravena — Economia** usa o formato novo de dashboard do Grafana 13 (`dashboard.grafana.app/v2`, abas e seções) e tem seis abas, cada uma respondendo a uma pergunta: **Resumo** (situação por moeda — veredito da semana, de quando são os dados e o agendamento da carga —, alertas disparados, massa das moedas e as últimas mudanças, numa tela de 1920×1080), **Moeda** (por moeda: saldo da semana em texto — "+11.600 Zinthos, criou mais do que destruiu", âmbar só acima de 1% da massa, o limite de atenção do crescimento — e de onde vem e para onde vai em barras divergentes, saída à esquerda e entrada à direita, sem transferências entre jogadores; criado e destruído por dia; concentração — fatia dos 20% maiores e massa em cada quinto, moedas sobrepostas porque é %; mediana e p90 do saldo, quem recebe; detalhe por motivo e conferência estoque × fluxos; tabela por motivo; câmbio e transferências; e o ciclo da alma gêmea, só com Zinthos entre as moedas escolhidas: vem do `soulmateCycle` do resumo do waifuletes; `above_cost` conta só divórcio com custo de cotas > 0 e pago > custo, `without_quota` = divórcios sem cotas, NULL nas horas carregadas de um waifuletes anterior ao campo), **Jogadores** (maiores saldos lado a lado e, numa seção por moeda, anomalias, quem mais ganhou e quem mais perdeu), **Atividade** (pessoas e comandos, do `cmd_usage.db`, só leitura), **Mudanças** (ficha de antes e depois de cada mudança; mudança sem moeda aparece uma vez por moeda escolhida) e **Diagnóstico** (alertas, confiança dos dados por fonte, moeda sem origem por moeda, motivos sem mapear, cargas, disponibilidade e glossário). Painéis que dependem da fase 2 aparecem com o selo "Indisponível — depende de: …" e se ligam sozinhos quando o dado existir (tabela `features`, regravada a cada carga); Petalitas (sem extrato) aparece nos painéis por moeda com "sem extrato (fase 2)". **Moedas**: botões no topo de Resumo, Moeda, Jogadores e Mudanças (All · Zinthos · Petalitas · Runas; cada um liga/desliga uma moeda, desligar a última volta para All) — painel Business Variable ligado à variável `moedas`, a mesma da lista suspensa "Moedas" do topo, que continua funcionando sem o plugin. Valor absoluto (fluxos, mediana/p90, rankings) é **um gráfico por moeda** (painel ou seção repetida pela variável; dentro da cópia `${moedas}` vale uma moeda só, por isso o SQL usa sempre `IN (${moedas:sqlstring})`); sobreposição só onde a escala é comparável (%, índice); nunca eixo duplo. **Escala** da massa no Resumo: índice (cada moeda dividida pelo próprio primeiro retrato da janela, início = 100, eixo logarítmico: mesma inclinação = mesmo crescimento %), valor, ou separado (um gráfico por moeda, com eixo próprio). Buraco de extrato já conhecido (moeda sem origem que não passa da maior das 8 semanas anteriores) fica em "atenção · conhecido"; "agir" é para desvio da própria base. Os JSON são gerados por `observability/grafana/tools/mkdash.py` (ver o LEIAME da pasta): não edite à mão. Cada moeda tem cor fixa em todo gráfico, nos dois temas (Zinthos #7D9DE3, Runas #82DFEA, Petalitas #B76271; Petalitas ficou com o tom mais escuro porque separa melhor de Zinthos para daltonismo — ΔE 16,4 contra 10,8 do rosa claro — e passa de 3:1 no tema claro; Runas tem pouco contraste no tema claro, por isso toda série tem legenda e nome). Emblemas das moedas (originais) aparecem como imagem nos cabeçalhos de texto; os botões só mostram o nome e a cor (o plugin não aceita imagem no modo botão). Expandir um painel é o modo View do Grafana (tecla `v` ou menu do painel): títulos e descrições valem sozinhos e um clique na legenda isola a série. Link direto para uma aba: `?dtab=<aba sem acentos e sem o caractere acentuado>`, ex. `dtab=moeda`, `dtab=mudanas`, `dtab=diagnstico` (o Grafana remove o caractere acentuado do slug); moedas pela URL: `&var-moedas=zinthos&var-moedas=runas`.

**Ravena — Uso de LLM** (`llm.json`, uid `ravena-llm`, link no admin; fonte Prometheus): requisições, falhas (contagem e %), latência p95 da requisição inteira (`llm.request`: fila, tentativas e fallback) e da chamada ao provedor (`chat <modelo>`), chamadas por modelo e por provedor ao longo do tempo, tabela por modelo (chamadas, falhas, p95) e ferramentas chamadas pelo LLM (`execute_tool <nome>`). Tudo das métricas que o `span_metrics` do collector deriva dos spans (`traces_span_metrics_calls_total` e `traces_span_metrics_duration_milliseconds_bucket`, dimensões `span_name`, `status_code`, `gen_ai_request_model`). Provedor depende da dimensão `gen_ai.provider.name` no `otel-collector.yaml` (recriar o `obs-otel-collector` depois de atualizar; antes disso a série aparece como "sem provedor"). Ficam fora (só nos traces, no Jaeger): tokens (`gen_ai.usage.*`; o span_metrics não soma atributos), tempo de fila (`ravena.llm.queue_wait_ms`) e tipo do pedido (imagem, tool calling). Sem OpenTelemetry ligado na ravena (`OTEL_ENABLED`) o dashboard fica vazio.

**Ravena — Jogador** (`jogador.json`, link no topo do painel da economia e em todo nome das tabelas): busca por nome, telefone ou ID e a ficha de um jogador (saldo por dia, fluxo por motivo, extrato diário e comandos). Fica num dashboard à parte para as caixas Buscar e Jogador não aparecerem no topo de todas as abas. A carga pede `GET /internal/economy/players` no waifuletes e no Jardim, um dia econômico por vez (o dia corrente é refeito a cada hora), e lê as Runas do bank.db; guarda `ECONOMY_ANALYTICS_PLAYER_DAYS` dias (padrão 90). Aumentar esse número não busca os dias antigos que faltam: a carga continua do último dia carregado e os dias a mais se enchem com o tempo (para tê-los já, recomeçar do zero). As Runas por jogador são geradas um dia por vez, cedendo o laço de eventos entre os dias; os retratos diários de Runas (`bank_daily_quotas`) saem agregados do SQLite por data. Uma pessoa junta os IDs dela nas três fontes: o número antes do `@`/`:`, celular do Brasil de 12 dígitos vira 13 (como o `PhoneUtils`), e LID do WhatsApp vira telefone pela `memory_identities` do `memory.db` (só leitura); LID sem correspondência aparece como "LID …". Mostra nome e telefone: decisão de produto (moeda de jogo, sem valor financeiro; o Grafana só é acessado por túnel ou com senha).

**Alertas** (`grafana/provisioning/alerting/economia.yaml`, pasta Economia, a cada 10 min): carga atrasada (intervalo da carga + 2 h, 3 h no padrão de hora em hora; só fontes que carregaram nas últimas 48 h; pausada não dispara), motivo sem mapear, moeda sem origem acima de 5% do criado na semana (Zinthos e Runas começam disparando por buracos de extrato conhecidos; some na fase 2) e divórcio de alma gêmea que pagou mais que as cotas. Não há ponto de contato configurado: aparecem em Alerting e no painel "Alertas da economia"; para receber aviso, configurar um contact point no Grafana.
**Mudanças registradas sozinhas.** A cada carga a ravena lê os parâmetros de balanceamento em produção (`GET /internal/economy/params` no waifuletes e no Jardim, mesma autenticação do resumo; Runas: `src/services/economyConstants.js`, o módulo puro de câmbio, cotas e loja que o `BankService` importa e que a carga lê direto no worker) e compara com a leitura anterior (tabela `params_current`). O que mudou vira uma anotação `origin = 'auto'` com valor antigo e novo (`annotations.detail.changes`). Hora: a mudança aconteceu entre a leitura anterior e esta (o teto é o instante em que a leitura voltou; `detail.between`); se o serviço subiu nesse intervalo (`startedAt`, também no detalhe) é a hora exata, senão vai para a hora cheia da leitura e, se o intervalo passa de 2 h (ravena parada, reload sem reiniciar), o rótulo termina em "(hora aproximada)". Mudança de câmbio das Runas (`cambio.*`) é anotada em **todas** as moedas (mexe também em Zinthos e Petalitas). Chave acrescentada vira anotação ("<chave> novo (valor)") quando a `version` do serviço é a mesma da leitura anterior (dado ou catálogo mudou sem deploy de código) ou quando começa com `catalog.` (item novo de catálogo, como planta nova relida a quente no Jardim). Não viram anotação: a primeira leitura (só guarda), chave acrescentada junto com `version` nova ou sem `version` (deploy que passou a expor constantes, nada mudou no jogo: vai para a base, para o log e para `detail.added`) e leitura com `schemaVersion` diferente da anterior (formato mudou: só regrava a base). Serviço sem a rota (404) fica de fora sem erro. Constante nova no `BankService` precisa vir de `economyConstants.js` ou entrar na lista de ignoradas do teste de guarda, com motivo (`test_economy_analytics.js`); números soltos no código e as regras do SlotsGame/FishingGame não aparecem na rota. Uma vez por dia econômico, para cada moeda com extrato, a carga também procura **possíveis mudanças** em cada dia completo desde o último olhado (até 35 dias para trás, depois de uma pausa): motivo novo (nenhuma linha nos 35 dias antes, e só com 35 dias de histórico carregado), motivo que sumiu (presente nos 7 dias antes com pelo menos 3 transações por dia) e valor médio por transação 30% fora do normal num motivo estável (variação abaixo de 10% nos 7 dias antes, pelo menos 20 transações no dia). Dia sem dados (total de transações 0 ou abaixo de 25% da mediana dos 28 dias antes: serviço fora, extrato incompleto) não emite nada. Valor por transação no mesmo dia de uma mudança automática da mesma moeda (ou de todas) já entra como `descartada`, com a referência dela em `detail.ref`. As outras entram como `origin = 'possivel'`, com marca âmbar, e se decidem com `economy-annotate.js --listar [--possiveis]` (mostra um id curto), `--confirmar <id> ["texto novo"]` ou `--descartar <id>` (a forma antiga `<ts> "<texto>"` continua valendo; manual e automática não se decidem). Descartada some da aba e dos gráficos, mas fica no banco. `--import` só acrescenta: anotação que já existe fica com a origem e o detalhe dela. **Voltar a ravena para uma versão anterior:** a partir da marca do banco (`application_id`, PR da carga) a guarda aceita tabelas desconhecidas; só uma versão anterior à marca recusaria o `analytics.db` por causa de `params_current` (carga para com "recusado: … não é do painel", sem apagar nada; desligue `ECONOMY_ANALYTICS_ENABLED` ou mova `data/economia-carga/` e `data/economia/analytics.db` para o lado). Se a carga recomeçar do zero, exporte antes as anotações com `--export`.

**Admin da carga** (`/admin` → **Carga da economia**; a tela antiga `/banco/admin?legado=1` ainda tem o cartão Painel da economia; rotas `src/BotAPI/routes/economyRoutes.js`, mesma autenticação do admin): estado por fonte (dados até, atraso, última tentativa e erro), agendamento (a cada 1, 2, 3, 6, 12 ou 24 h, cron `5 */N * * *`; pausar/retomar; rodar agora), possíveis mudanças com Confirmar/Descartar e o formulário "Registrar mudança" (texto, moeda, hora opcional). Rotas: `GET /api/economy/admin/status`, `POST …/schedule {everyHours}` (ou `{useDefault: true}`, a opção "padrão do .env" do seletor de intervalo, que apaga a escolha do admin), `POST …/pause`, `POST …/resume`, `POST …/run` (202 na hora; rodada em andamento não é duplicada), `GET|POST …/annotations`, `POST …/annotations/decide {id, decision, texto?}`. Os POST exigem `Content-Type: application/json` (415) e recusam `Sec-Fetch-Site: cross-site` e `Origin` de outro host (403); com `ECONOMY_ANALYTICS_ENABLED` diferente de `true` (ou a carga parada) respondem 409. Tudo passa pelo worker da carga. O agendamento fica em `meta` (`schedule.every_hours`, `schedule.paused`, `schedule.updated_at`; a escolha do admin vale mais que `ECONOMY_ANALYTICS_EVERY_HOURS`, que vale mais que 1 h) e o retrato é republicado na hora, então o Grafana pode mostrar "ativa/pausada/a cada N h". O intervalo em vigor (qualquer que seja a origem) vai para `schedule.effective_every_hours` na subida e a cada rodada; é ele que o painel e o alerta de carga atrasada leem (com `schedule.every_hours` e 1 h de reserva). Pausada, a carga não agenda nem roda a rodada da subida; "rodar agora" continua valendo. A retomada continua de onde parou, em pedaços de 30 dias (como a primeira carga); por jogador, um dia por vez; a detecção de possíveis mudanças olha os dias pulados (até 35). "Quem recebe" é calculado uma vez por dia econômico, só para o dia da rodada: com intervalo de 12/24 h ou depois de uma pausa, os dias sem rodada ficam sem essa linha (é um retrato dos 7 dias anteriores com o saldo daquele momento; não dá para refazer depois). `ECONOMY_ANALYTICS_RUN_WITH_DISABLE_ACTIVITY=true` liga a carga mesmo com `DISABLE_ACTIVITY=true` (só demo/teste com bancos próprios).

Estado da carga: `docker exec ravena-ai node scripts/economy-status.js`. Anotação (mudança de regra, correção de extrato; aparece como marca nos gráficos de tempo e vira uma linha na aba Mudanças, com antes e depois, Δ comparado com a variação semanal normal, situação e os motivos que mais mudaram): `docker exec ravena-ai node scripts/economy-annotate.js "Descrição curta" [zinthos|petalitas|runas|todas] [data ISO]`; `--export` / `--import` (stdin) salvam e restauram as anotações. Os scripts rodam da raiz do projeto (`/app` no contêiner): leem o `.env` e resolvem os caminhos a partir dela. Tipos de motivo e mapeamento: `src/services/EconomyAnalyticsMapping.js` (`non_monetary` = linha que não mexe no saldo, fora de todas as somas).

A carga nunca apaga nem altera dado existente: o `bank.db` é aberto só-leitura e ela só escreve no banco de trabalho e no retrato publicado. O banco de trabalho e o diretório publicado são recusados (erro na subida da carga e nos scripts) se estiverem em `data/sqlites`, apontarem para o `bank.db` ou caírem sobre um SQLite que não seja do painel. "Do painel" = tem a marca `PRAGMA application_id = 0x45434F4E` ("ECON", gravada pela carga nos dois arquivos); com a marca, tabela desconhecida é aceita (voltar a ravena para uma versão anterior com o banco de uma mais nova não é recusado). Banco sem marca só é aceito se todas as tabelas forem do painel (criado antes da marca) e passa a ser marcado; outra marca ou tabela alheia = recusado.

Massa histórica de Zinthos: no primeiro retrato alinhado (`totalAtWindowEnd`), a carga anda para trás pelos fluxos já carregados e grava a massa total de cada virada de dia (04:00 BRT) desde o primeiro fluxo, uma vez só (meta `mass_reconstructed:zinthos`), sem sobrescrever retrato real. Faixas, percentis e concentração do passado ficam vazios. Mesma ressalva de `totalAtWindowEnd` (mudança de saldo sem linha no extrato cai antes dela) e os retratos reconstruídos ficam fora da conferência de moeda sem origem, onde dariam zero por construção. Uma recarga de fluxos (`economy-reload`) não refaz essa massa nem o detalhe por jogador (`player_daily`): só os totais por hora. A massa desconta todo motivo `non_monetary` do mapeamento (hoje `HOSTING_FEE_WAIFU`). Runas já tem retratos diários reais (`bank_daily_quotas`); Petalitas não tem extrato.

Antes da primeira publicação (cerca de 1 minuto depois da subida) os painéis mostram erro da fonte ("unable to open database file"), não "No data". Se a ravena rodar fora do Docker, como usuário comum, e o compose do Grafana tiver criado `data/economia` como root, a publicação falha com `EACCES`: crie o diretório antes (`mkdir -p data/economia`, como o usuário do bot); o `economy-status` mostra a data do retrato publicado.

Resumo: confiança (de quando são os dados, atraso, extrato e motivos sem mapear por fonte), veredito por moeda (situação ok / atenção / agir pelo pior entre crescimento semanal — 1% / 3%, contra um retrato de 7 a 9 dias antes, senão "sem dados" — moeda sem origem em % da massa — 0,1% / 0,5% — e em % do criado — 1% / 5% — e motivo sem mapear, que deixa pelo menos em atenção; a coluna "Por quê" diz qual critério pesou; limites provisórios; Zinthos e Runas já começam em "agir" por buracos de extrato conhecidos), de onde vem e para onde vai cada moeda escolhida (aba Moeda: barras por motivo e, na tabela, os 8 motivos de maior líquido por moeda, todo motivo sem mapear e "Outros") e as últimas mudanças registradas. Nomes legíveis dos motivos: tabela `reason_labels`, preenchida de `EconomyAnalyticsMapping.LABELS`; a cada subida a carga regrava o tipo de toda linha do histórico (`flows_hourly` e `player_daily`, na mesma transação) que difere do mapeamento atual (não depende de subir `MAPPING_VERSION`). Para corrigir uma janela de fluxos sem tocar nos saldos (motivo novo, extrato corrigido no serviço): `docker exec ravena-ai node scripts/economy-reload.js --moeda zinthos --de 2026-11-01 --ate 2026-11-15` (até 90 dias; `--saldos-runas` preenche retratos diários de Runas que faltam). Como os retratos de saldo guardados nunca são reescritos, uma correção retroativa recarregada desloca a moeda sem origem para o dia antigo; é esperado. Os pedaços históricos da carga inicial pedem `balances=0` aos serviços; o Jardim (sem extrato) é uma chamada só.

As UIs ficam sempre em `127.0.0.1` (fixo no compose). Para abrir de outra máquina, use túnel SSH (seção 4).

Limites de memória: collector 512 MB, Jaeger 1 GB, Prometheus 512 MB, Grafana 512 MB. Em uso real a stack fica bem abaixo disso. Os dados ficam nos volumes `jaeger-badger`, `prometheus-data` e `grafana-data`.

**Disco:** o Badger não tem teto de tamanho, só TTL. No teste local com tráfego sintético intenso (~75 mil spans em 45 min) ocupou cerca de 60 MB. Com o volume real do bot, 7 dias devem ficar na casa de centenas de MB. Se apertar, reduza `JAEGER_RETENTION` (ex.: `72h`). Ver o uso: `docker system df -v | grep jaeger-badger`.

**Healthchecks:** Jaeger, Prometheus e Grafana têm healthcheck. O collector usa imagem distroless (sem shell); a saúde dele aparece no painel "Saúde do pipeline" do dashboard (spans aceitos/recusados).

Para mudar um arquivo de config, recrie o container: `docker compose -f observability/docker-compose.yml up -d --force-recreate <serviço>`. No Docker Desktop, o bind de arquivo único não vê edições feitas com `sed -i`.

### Rede

Os três projetos são composes separados que já se falam por `host.docker.internal` (`extra_hosts: host-gateway`). Os serviços exportam para **`http://host.docker.internal:4318`**. Não usamos uma rede Docker externa compartilhada porque `external: true` faz o `docker compose up` **falhar** quando a stack de observabilidade não existe, e isso quebraria quem não a usa.

- **Linux nativo (servidor):** `OTEL_BIND_ADDR=172.17.0.1` (gateway da `docker0`). Os containers alcançam a porta e ela fica invisível na LAN e na internet. Com o padrão `127.0.0.1` os containers **não** alcançam o collector (a telemetria simplesmente não chega). Confira o IP com `ip -4 addr show docker0`.
- **Docker Desktop (Windows/macOS/WSL):** funciona com o padrão `127.0.0.1`.
- **Nunca `0.0.0.0`:** portas publicadas pelo Docker passam por cima do `ufw`/iptables do host, e o OTLP não tem autenticação.

## 2. Ligar a telemetria em cada serviço

No `.env` de cada serviço (o `.env.example` traz o bloco comentado):

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:4318
# OTEL_SERVICE_NAME=ravena-ai   (padrão)
```

Depois, `docker compose up -d --build ravena-ai`. O log deve mostrar `[otel] telemetria ligada → ...`.

| Variável | Padrão | Descrição |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (vazio = desligado) | Endpoint OTLP/HTTP do collector |
| `OTEL_SDK_DISABLED` | — | `true` desliga mesmo com o endpoint definido |
| `OTEL_SERVICE_NAME` | `ravena-ai` | Nome do serviço |
| `OTEL_DEPLOYMENT_ENVIRONMENT` | `NODE_ENV` | `deployment.environment.name` |
| `OTEL_SQLITE_SLOW_MS` | `20` | Consultas SQLite acima disso viram span próprio |
| `OTEL_METRIC_EXPORT_INTERVAL` | `30000` | ms entre envios de métricas |
| `OTEL_LOG_LEVEL` | `error` | Log interno do SDK |

Como carrega: `node --require ./src/telemetry/otel.js index.js` (CMD do Dockerfile e `npm start`). Os helpers de spans de negócio ficam em `src/telemetry/index.js` e só usam `@opentelemetry/api`. Desligado, tudo é no-op.

Versões: o SDK está fixado na linha `@opentelemetry/sdk-node@0.223.x`, a última compatível com Node 20 (a 0.300+ exige Node ≥ 22.15). Ao migrar a imagem para Node 22, dá para subir para a linha 0.30x.

## 3. O que é instrumentado

**Automático:**
- HTTP de entrada: BotAPI Express, webhooks.
- HTTP de saída: **axios** (via `http`) e **fetch** (via `undici`), que injetam `traceparent` (W3C) nas chamadas ao waifuletes, ao Jardim e aos LLMs.
- ioredis.
- Runtime Node: event loop, GC, heap.

**Ruído descartado:**
- `/health`, estáticos e o long-poll `getUpdates` do Telegram;
- chamadas HTTP de saída **sem span pai**, como os health-checks periódicos dos serviços de IA e da whatsgoapi (sem isso, viravam dezenas de traces soltos por minuto);
- no collector, comandos Redis com menos de 1 ms (eram cerca de metade dos spans do waifuletes; os lentos continuam).

**Spans de negócio** (nomes de baixa cardinalidade; IDs nunca no nome):

| Span | Kind | Atributos principais |
|---|---|---|
| `chat.message process` | CONSUMER (raiz por mensagem) | `messaging.system` (telegram/whatsapp/discord), `ravena.chat.type`, `ravena.message.type`, `ravena.message.lag_ms` (atraso entre o envio e o processamento), `ravena.chat.id`, `ravena.user.id`, `ravena.user.alt_id` (LID/telefone alternativo), `app.outcome`/`app.reject.reason` (spam, blocked_user, debounce, spam_ban, filtered_nsfw, filtered_words, filtered_links, filtered_person, filtered_regex, group_paused) |
| `nsfw detect` | INTERNAL | `ravena.chat.id`, `ravena.user.id`, `ravena.nsfw.media_type`, `ravena.nsfw.is_group_filter`, `ravena.nsfw.detect_all`, `ravena.nsfw.is_nsfw`, `ravena.nsfw.reason`, `ravena.nsfw.category`, `app.outcome`/`app.reject.reason` (filtered_nsfw se o filtro do grupo atuar) |
| `command <nome>` / `command custom` | INTERNAL | `app.command.name`, `app.command.category`, `app.command.type` (fixed/custom/auto), `app.outcome` (ok/rejected/error), `app.reject.reason` (cooldown, rate_limit, muted, time_window, `downstream_<status>`, not_admin, not_superadmin, unknown_command), `ravena.downstream.*` (chamadas, falhas, último status/serviço), eventos `command.checks_passed` e `command.method_done` |
| `command custom` (atributos extras) | INTERNAL | comando personalizado com `argPick` ligado e número válido (`!comando 3`): `ravena.custom.arg_pick=true`, `ravena.custom.response_index` (posição escolhida, começando em 1) e `ravena.custom.response_count` (total de respostas). Sem número válido, nenhum desses atributos é gravado (a resposta é sorteada) |
| `llm.request` | INTERNAL | fila: `ravena.llm.queue_wait_ms`, `ravena.llm.priority`, `ravena.llm.tool_calling`, `ravena.llm.has_image`, `ravena.llm.humanize`; desfecho: `ravena.llm.outcome` (`success`/`recovered`/`failed`), `ravena.llm.provider_failures`, `ravena.llm.recovered`, `app.outcome=error` (em falha definitiva); evento `llm.format_error` (`ravena.llm.provider`) quando um provedor devolve JSON inválido antes do fallback |
| `chat <modelo>` | CLIENT (GenAI semconv) | `gen_ai.operation.name=chat`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`/`output_tokens` (somados entre rodadas de tool), `ravena.llm.rounds`, `ravena.llm.provider` |
| `execute_tool <ferramenta>` | INTERNAL | `gen_ai.tool.name` |
| `sqlite <OP> <tabela>` | CLIENT, só se ≥ `OTEL_SQLITE_SLOW_MS` | `db.system.name=sqlite`, `db.operation.name`, `db.collection.name`. Todo span também acumula `ravena.sqlite.total_ms` e `ravena.sqlite.calls` (o better-sqlite3 é síncrono e bloqueia o event loop) |
| `market transfer.runas` / `market transfer.farm` | INTERNAL | dentro de `POST /api/market/transfer` (chamado pelo waifuletes). Contagens (`ravena.market.*`), evento `market.compensation.started`, `ravena.market.compensated` |
| `donation cosmetics grant` | INTERNAL | dentro de `awardDonorBonuses` (webhook Tipa.ai, `!sa-addDonate*`, script retroativo). `ravena.donation.clean_number`, `ravena.donation.total_amount`, `ravena.donation.backgrounds`, `ravena.donation.borders`, `ravena.donation.source` (`donation_reward`/`donation_retroactive`), `app.outcome` (ok/error); erros de grant/conta registados via `recordError` |
| `management command.ai_draft` | INTERNAL | dentro de `POST /api/custom-commands/:groupId/ai-draft` (painel do grupo, botão "Criar com IA"). `ravena.chat.id`, `ravena.management.draft_responses`, `ravena.management.draft_renamed` (o gatilho sugerido já existia e foi trocado), `app.outcome`; recusas com `app.reject.reason` (`too_short`, `too_long`, `rate_limit` (10 por grupo por hora), `invalid_output`). Nunca leva a descrição nem a resposta da IA. O `llm.request` fica dentro dele |
| `account register` / `account login` / `account password.reset` | INTERNAL | contas do hub (`src/services/AccountService.js`). `app.outcome`; no cadastro, `ravena.account.platform` (de onde veio o link do `!hub`); no login, `ravena.account.with_identity` (veio de um link e vinculou a plataforma); recusas do login com `app.reject.reason` (`bad_credentials`, `rate_limit` com 5 erros por usuário ou 20 por IP em 15 min, `invalid_code`, `identity_taken`). Nunca leva usuário, senha, token nem código |
| `hub overview` | INTERNAL | resumo do `/hub` (`src/services/HubOverviewService.js`): banco, pesca, slots, waifuletes, jardim e fatos em paralelo, cada fonte com 4 s de limite. `ravena.hub.sources_failed` (quantas fontes não responderam; a página mostra o resto) |
| `hub app.open` | INTERNAL | link já logado aberto pelo hub (`src/BotAPI/routes/hubRoutes.js`). `ravena.hub.app` (`banco`, `waifuletes` ou `jardim`). Nunca leva o link nem o token |
| `hub groups.list` | INTERNAL | "Meus grupos" do hub (`src/services/HubGroupsService.js`): grupos em que a pessoa já abriu o `!g-painel`, revalidando se ainda é admin. `ravena.hub.groups_listed` (quantos grupos voltaram) |
| `hub groups.open` | INTERNAL | abre o painel de um grupo pelo hub. Recusa de negócio vira `app.outcome: rejected` com `app.reject.reason` `not_listed` ou `not_admin`. Nunca leva o token nem o id do grupo |
| `account principal.request` / `account erase.request` | INTERNAL | pedidos de escolher a conta principal e de apagar tudo no `/hub/conta` (`src/services/AccountJobService.js`). `ravena.account.principal` (plataforma escolhida), `ravena.account.job_steps`. Recusas com `app.reject.reason` (`bad_credentials`, `wrong_phrase`, `proof_required`, `job_pending`, `invalid_choice`). Nunca leva senha, frase nem código |
| `account job.erase` / `account job.principal` | INTERNAL (raiz) | execução do pedido, num trace próprio (agendada a cada 10 min ou logo depois do pedido da principal). Filhos `account job.step` com `ravena.userdata.op` (`erase`/`move`) e `ravena.userdata.system` (`local`, `waifuletes`, `jardim`); falha marca ERROR e o job tenta de novo |
| `account admin.list` / `account admin.stats` / `account admin.rename` / `account admin.password` | INTERNAL | aba Pessoas → Hub do `/admin` (`src/services/AccountService.js`, rotas `/api/admin/hub/*`). `app.outcome`; na lista, `ravena.account.count`; na senha, `ravena.account.generated` (senha temporária gerada). Nunca leva usuário, senha nem IP |
| `account delete` | INTERNAL | último passo do apagar tudo: conta, vínculos, sessões, códigos e IPs. `ravena.account.identities` |
| `command hub` (atributos extras) | INTERNAL | `ravena.hub.platform`, `ravena.hub.in_group`, `ravena.hub.has_account`; recusa `group_not_supported` (Telegram/Discord em grupo) ou `pv_not_allowed` |
| `invite telegram.alert` | INTERNAL | alerta enviado ao grupo de convites do Telegram (`GRUPO_INVITES_TELEGRAM`) quando a notificação de convite falha no WhatsApp (ex.: bot fora do `grupoInvites`), em `src/InviteSystem.js`. `ravena.invite.sem_motivo` (convite repassado sem motivo informado). Nunca leva texto de mensagem nem motivo digitado pelo usuário |
| `POST /api/update-group` (atributos extras) | SERVER | quando o salvamento do painel põe canais de live ou vídeo novos: `ravena.streams.added` (canais novos no salvamento) e `ravena.streams.subscribed` (quantos o monitor passou a acompanhar na hora; 0 com o monitor parado ou o canal já acompanhado por outro grupo) |
| `whatsapp user_info.batch` | INTERNAL | consulta em lote a `POST /user/info` (`src/WhatsAppBotGo.js:prefetchContactsDetails`) para pré-aquecer contatos de menções visíveis ou eventos de participantes sem rajadas sequenciais. Atributo: `ravena.whatsapp.batch_size` (e `ravena.whatsapp.user_info.circuit_open` quando o disjuntor pós-429 está aberto) |
| `command g-addPasta` / `g-delPasta` / `g-cmd-setPasta` | INTERNAL | pastas de comandos personalizados do grupo. `ravena.cmdFolder.op` (`created`/`deleted`/`moved`/`cleared`); recusas com `app.reject.reason` (`invalid_folder_name`, `folder_exists`, `folder_not_found`, `command_not_found`). O nome da pasta não vai para atributo (dado digitado pelo usuário). No painel web, as rotas `GET/POST/DELETE /api/cmd-folders/:groupId` ficam no span SERVER do Express |
| `fazenda harvest.reconcile` | INTERNAL | dentro de `POST /api/games/fazenda/harvest` (chamado pelo Jardim). `ravena.fazenda.credited_count` |
| `slots history.write` | INTERNAL | grava o histórico dos giros do `!slots` numa transação só (até 500 linhas). `ravena.slots.history_rows`. O span `command slots` que o contém acumula `ravena.slots.rolls`, `ravena.slots.wins`, `ravena.slots.partial_wins`, `ravena.slots.diamond_jackpot` e `app.outcome`/`app.reject.reason` (invalid_quantity, no_coins, insufficient_coins). O span `command slots-coin` acumula `ravena.slots.coins`, `ravena.slots.total_plays`, `ravena.slots.total_wins` e `ravena.slots.below_passive_cap` |
| `feedback common_groups` / `feedback media.save` / `feedback telegram.send` / `feedback store.create` | INTERNAL | dentro de `command bug` / `command sugestao` / `command duvida` (`src/functions/FeedbackCommands.js`): gravação do feedback no `feedback.db`, persistência opcional do anexo de imagem/vídeo (`feedback-media/`), busca de grupos em comum com o usuário (API do bot + fallback no banco) e encaminhamento para o grupo de sugestões do Telegram (`TELEGRAM_GRUPO_SUGESTOES`, com botões; como mídia com caption até 1024 chars ou texto + mídia em reply) ou o chat administrativo (sem botões). `ravena.feedback.tipo` (`bug`/`sugestao`/`duvida`), `ravena.feedback.id` (0 quando o store falhou), `ravena.feedback.alvo` (`grupo`/`admin`), `ravena.feedback.has_media` (0/1), `ravena.feedback.media_kind` (`image`/`video`/`none`), `ravena.feedback.media_bytes` (no span `media.save`), `ravena.feedback.telegram_sent`; recusas do comando com `app.reject.reason: mensagem_curta` (mín. 30/15/15 caracteres) ou `midia_muito_grande` (> 20 MB). Nunca leva o texto do feedback nem nome de usuário em span/atributo |
| `command sugestoes` | INTERNAL | lista os feedbacks do usuário no `feedback.db` (`!sugestoes`). `ravena.feedback.listados`; recusa `app.reject.reason: sem_feedbacks` quando o usuário nunca enviou nada |
| `feedback triagem` | INTERNAL (raiz) | triagem em background da colocação do usuário logo após o feedback ser gravado (`src/services/FeedbackTriageService.js`, disparo fire-and-forget em `FeedbackCommands.handleFeedback` — nunca bloqueia nem interrompe o comando). Motor `FEEDBACK_TRIAGEM_MOTOR`: `llm` (default, `LLMService.getCompletion`), `hermes` (webhook do agente; a triagem volta pela rota interna `POST /internal/feedback/:id/triagem` autenticada por `FEEDBACK_TRIAGEM_HERMES_SECRET`) ou `off`. Root linkado ao span do comando (`command bug`/`command sugestao`/`command duvida`). `ravena.feedback.id`, `ravena.feedback.tipo`, `ravena.feedback.motor` (`llm`/`hermes`), `ravena.feedback.triagem_chars`; `app.outcome` (`ok`/`error`/`skipped`/`dispatched`). Nunca executa ações nem leva o texto do feedback em atributo |
| `feedback implementar` | INTERNAL | dispatch do botão Implementar do /admin (#/feedback) para o Hermes (`src/services/FeedbackImplementService.js`, rota `POST /api/admin/feedback/:id/implementar`): webhook assinado V2 (`FEEDBACK_IMPLEMENTAR_HERMES_URL`/`_SECRET`) com id/tipo/texto/triagem/instruções extras — sem user_key/JID/nome. `ravena.feedback.id`, `ravena.feedback.tipo`, `ravena.feedback.tem_instrucoes`; `app.outcome` (`dispatched`/`error`) |
| `feedback telegram.resolve` | INTERNAL (raiz) | desfecho de feedback a partir do grupo de sugestões do Telegram (`src/services/TelegramNotificationService.js`): botão Atendido/Recusado (`fb_atender`/`fb_rejeitar`) ou mensagem manual do operador (`#<id> atendida <link>` / reply com o link), com busca do título/descrição do PR no GitHub e aviso ao usuário na plataforma de origem. Trace próprio (o clique/reply chega fora do comando original). `ravena.feedback.tipo`, `ravena.feedback.id`, `ravena.feedback.desfecho` (`atendida`/`recusada`), `ravena.feedback.user_notified` (0/1), `app.outcome` (`ok`/`error`) |
| `hub feedback.cancel` | INTERNAL | cancelamento de feedback pelo dono no hub (`POST /api/hub/feedback/:id/cancel`, `src/BotAPI/routes/hubRoutes.js`): feedback aberto vira `cancelada` no `feedback.db` com `resolvida_por=usuario` (cancelamento suave, não apaga a linha) e a mensagem no grupo de sugestões é editada com "🚫 Cancelada pelo usuário" e os botões removidos. `ravena.feedback.id`, `ravena.feedback.tipo`, `app.outcome` (`ok`/`error`). Sem texto nem nome de usuário em atributo |
| `waifu marry.scheduled` | INTERNAL (raiz) | casamento agendado do `!mu-casar` quando o timer dispara: trace próprio com link para o comando que agendou. `ravena.marry.wait_ms`, `app.outcome` (inclui `already_claimed` e a resposta do waifuletes) |
| `waifu marry.digest.register` | INTERNAL | dentro de `notifySpecialMarriage` (`src/services/LegendaryMarriageDigestService.js`): acumula o casamento lendário do dia no balde JSON para o resumo das 20:00. `ravena.waifu.acquisition_type` (`roll`/`cotas`/`waifinder`), `ravena.waifu.digest.day_total`. Nunca leva nome de jogador nem de personagem |
| `waifu soulmate.queue.enqueue` | INTERNAL | dentro de `notifySoulmateAchievement` (`src/services/SoulmateNotificationQueueService.js`): persiste a intenção de notificação de soulmate antes do envio (dedup por jogador+personagem). `ravena.waifu.character.id` |
| `waifu soulmate.queue.flush` | INTERNAL | retry de pendências vencidas da fila de soulmate (agendador a cada 60s, trace próprio). Sem IDs nem nomes de jogador/personagem |
| `waifu marry.digest` | INTERNAL (raiz) | resumo consolidado dos casamentos lendários do dia às 20:00 BRT (trace próprio, sem relação com o comando original). `ravena.waifu.digest_count` (casamentos no resumo), `ravena.waifu.digest.sent` (canais que aceitaram), `app.outcome`/`app.reject.reason` (`no_channel`, `send_failed`). Falha ao gerar o slideshow vira evento de erro no span e o envio segue só com o texto |
| `telegram polling.state` | INTERNAL (raiz) | mudança de estado do long-poll do Telegram, não uma por pedido (`src/services/TelegramPollingBackoff.js`): uma `failing` a cada troca de tipo de falha, uma `recovered` na volta e uma `stopped` quando o token é recusado por cerca de 1 minuto seguido (recusas antes disso e tempo esgotado não geram span). `ravena.telegram.polling.loop` (notifications/bot; `bot` inclui o `getMe` da inicialização), `ravena.telegram.polling.state` (failing/recovered/stopped), `ravena.telegram.polling.failure` (token_rejected, conflict, rate_limited, http_error, network), `ravena.telegram.polling.status` (HTTP), `ravena.telegram.polling.attempts`, `app.outcome` (ok na volta, error nos demais). Sem token nem ID |
| `group bots_in_group.update` | INTERNAL | muda a lista de bots presentes no grupo (`bots_in_group`); só quando ela muda, não por mensagem. `ravena.chat.id`, `ravena.bot.id`, `ravena.group.bot_present` (true: visto em mensagem ou na própria entrada; false: saiu) |
| `group leave.process` | INTERNAL | processamento de saída de participante ou do bot no grupo (`EventHandler.processGroupLeave`). `ravena.chat.id`, `ravena.user.id`, `ravena.bot.id`, `ravena.group.is_bot_leaving`, `ravena.group.leave_decision` (`explicit`, `bot_id_match`, `other_user_phone`, `other_user_pn_jid`, `other_user_lid`, `other_user_resolved_pn`, `live_not_in_group`, `not_bot`), `ravena.group.removal_punishment` (`full`: bloqueia quem removeu e os admins, padrão de bot comum e comunitário sem `blockRemovedores` salvo e de qualquer bot com `blockRemovedores=true`; `invites`: só bloqueio de convites, bot comum ou comunitário com `blockRemovedores=false`; `none`: sem bloqueio, VIP e privado sem `blockRemovedores=true`) |
| `whatsgo instance.cleanup` | INTERNAL (raiz) | limpeza da instância WhatsApp 15 min depois de desconectar ou de sair da tela de pareamento. `ravena.bot.id`, `ravena.instance.cleanup.action` (postponed: tela aberta ou estado mudou durante a consulta; unavailable: a whatsgoapi não informou o status; absent: a instância não existe mais; synced; reconnected; deleted). unavailable e falha ao apagar tentam de novo em 15 min |
| `POST /reconnect/:botId` / `POST /qrcode-initconnect/:botId` / `POST /recreate/:botId` (atributos extras) | SERVER | recusa com 409: `app.outcome=rejected` + `app.reject.reason`: `no_instance` (pedido de conexão sem instância na WhatsGoAPI), `instance_exists` ou `instance_unknown` (`/recreate?onlyIfMissing=1` quando a instância existe ou a WhatsGoAPI não confirmou que falta) |
| `instancias avatar.refresh` | INTERNAL | dentro de `POST /api/bots/:botId/avatar` (botão "Atualizar fotos" do `/admin`): pede a URL da foto ao whatsgoapi, baixa os bytes e grava `public/os/img/profiles/<botId>.jpg`. Recusas com `app.outcome=rejected` + `app.reject.reason`: `non_whatsapp` (instância Telegram/Discord), `not_connected` (sem conexão com o WhatsApp), `no_photo` (a instância não tem foto ou a privacidade bloqueia). Nunca leva número nem JID |
| `economy.analytics.run` / `economy.analytics.load` | INTERNAL (raiz) / INTERNAL | carga horária do painel da economia (`ECONOMY_ANALYTICS_ENABLED=true`), emitidos pelo worker da carga. Por fonte: `economy.source` (zinthos/petalitas/runas), `economy.window.from`/`to` (epoch ms), `economy.live` (janela que chega à hora atual), `economy.rows`, `economy.unknown_reasons`. Sem ID de usuário |
| `command mu-foto` (atributos extras) | INTERNAL | `ravena.waifu.photo.requested`/`used`/`total` e `ravena.waifu.photo.fallback` (foto pedida inválida, caiu na padrão) |
| `command mu-rank` / `command mu-ranking` / `command mu-top` / `command mu-lb` (atributos extras) | INTERNAL | `ravena.waifu.rank_scope` (casamentos, zinthos ou consolidado), `ravena.waifu.rank_all` (boolean: pediu `all`; sempre false no consolidado) e `ravena.waifu.rank_count` (inteiro: jogadores listados; no consolidado, soma das duas listas) |
| `command mu-diario` / `command mu-r*` / `command faz-diario` / `command faz-*` (atributos extras) | INTERNAL | check-in diário: `ravena.waifu.daily.source` (api_claimed, api_cooldown, api_error, api_unexpected, cache_claimed, cache_cooldown) e `ravena.waifu.daily.amount`; `ravena.fazenda.daily.source` (api_claimed, api_cooldown, api_error, cache_claimed, cache_cooldown), `ravena.fazenda.daily.coins`/`items`. Quando o cache local (`src/services/DailyCheckinCache.js`) responde sem chamar o microsserviço, o 400 do parceiro não acontece, então `!mu-diario` e `!faz-diario` já resgatados gravam `app.outcome=rejected` + `app.reject.reason=daily_already_claimed` |
| `command d-botname` / `command d-botavatar` / `command d-botavatar-reset` (atributos extras) e `discord avatar.download` / `discord profile.update` | INTERNAL | personalização do bot por servidor do Discord (`src/functions/DiscordCommands.js`). Recusas no span do comando: `app.outcome=rejected` e `app.reject.reason` (not_discord, not_guild, no_permission, missing_name, name_too_long, no_image, image_too_large, download_failed, bot_missing_permission). `discord avatar.download` baixa o anexo (até 8 MB): `ravena.discord.avatar.bytes`, `ravena.discord.avatar.type`. `discord profile.update` envolve o `editMe`: `ravena.discord.profile.field` (nick/avatar) |
| `fipe search` | INTERNAL | dentro de `command fipe` e da tool `query_fipe_price` (`src/functions/FipeCommands.js`): busca marca/modelo/ano na API FIPE e monta a lista de preços. `ravena.fipe.has_year`, `ravena.fipe.has_fuel`, `ravena.fipe.results` (quantos veículos voltaram). Recusas do comando com `app.outcome=rejected` + `app.reject.reason` (`sem_consulta`, `sem_resultado`). Nunca leva o texto digitado pelo usuário em atributo |
| `pokedex fetch` | INTERNAL | consulta à PokéAPI do `!pokedex` (`src/functions/PokedexCommands.js`): busca o Pokémon por nome ou id (cache em memória). `ravena.pokedex.query_type` (nome/id). O span `command pokedex` grava `ravena.pokedex.found`, `ravena.pokedex.random` e `app.outcome=rejected` + `app.reject.reason=pokemon_nao_encontrado` quando a busca não acha nada. Sem o nome digitado |
| `translate batch` | INTERNAL | tradução automática (`autoTranslateTo` do grupo) das partes de um envio no `sendReturnMessages`, em lotes de até 12.000 caracteres (`src/utils/LLMTranslate.js`). `ravena.translate.parts` (textos traduzidos), `ravena.translate.batches` (lotes), `ravena.translate.fallbacks` (lotes cuja resposta não pôde ser separada e foram traduzidos parte a parte). Sem texto nem idioma |
| `jogos igdb.search` | INTERNAL | consulta ao IGDB do `!jogos` e da tool `search_game`. `ravena.jogos.limit`, `ravena.jogos.results`, `ravena.jogos.token_retry` (token renovado após 401). Falha de token marca o span como erro com `error.type=IGDB_AUTH`. O span `command jogos` grava `app.outcome=rejected` + `app.reject.reason=not_found` quando a busca não acha nada. Sem o nome buscado |
| `fortnite api.request` | INTERNAL | chamada à api-fortnite.com dos comandos `!fortnite`, `!fortnite-loja` e `!fortnite-temporada` (`src/functions/FortniteCommands.js`). `ravena.fortnite.endpoint` (account, stats, shop, season), `ravena.fortnite.status` (HTTP). O span `command <nome>` recebe `ravena.fortnite.cache_hit`, `ravena.fortnite.matches`/`modes` (jogador), `ravena.fortnite.shop.entries`/`search`/`matches` (loja), `ravena.fortnite.season` e `app.outcome=rejected` + `app.reject.reason` (missing_nick, not_configured, not_found, private_stats, rate_limited, no_results). Chave inválida (401) e falha da API marcam erro. Sem o nome buscado |
| `storage get` / `storage upload` / `storage delete` / `storage delete_group` | INTERNAL | Operações de mídia no storage S3/disco: `ravena.storage.bucket`, `ravena.storage.key`, `ravena.storage.filename`, `ravena.storage.category`, `ravena.chat.id`, `ravena.storage.source` (s3/s3-legacy/cache/disk), `ravena.storage.size`, `ravena.storage.deleted_count`, `app.outcome` (ok/rejected/error), `app.reject.reason` (not_found) |
| `sticker encode.animated` | INTERNAL | Conversão FFmpeg para WebP animado com fallbacks (`!sticker`, `!shq`, `!slongo`, `!slongohq`, `!sq*`): `ravena.sticker.crop_type`, `ravena.sticker.profile_count`, `ravena.sticker.queue_wait_ms`, `ravena.sticker.attempts`, `ravena.sticker.profile_desc`, `ravena.sticker.size_bytes`, `ravena.sticker.approved`. Os spans `command <nome>` de figurinhas também recebem `ravena.sticker.crop_type`, `ravena.sticker.mime_type` e `ravena.sticker.size_bytes` |
| `sticker sound.fuse` | INTERNAL | Fusão de figurinha citada com áudio (`[figurinha] -> [áudio] -> !s`): `ravena.sticker.crop_type`, `ravena.sticker.has_audio`, `ravena.sticker.audio_mime`, `app.outcome`/`app.reject.reason` (`audio_without_quoted_sticker`). Atributos extras em `command sticker`/`command s`: `ravena.sticker.crop_type`, `ravena.sticker.has_audio`, `ravena.sticker.extracted_audio` |
| `sticker text.render` | INTERNAL | Renderização de bubble estilo WhatsApp para `!s` em reply de mensagem de texto: `ravena.sticker.text_length`, `ravena.sticker.text_truncated` |
| `group leave.recent_messages` | INTERNAL | Busca até 15 mensagens recentes do grupo (`SummaryCommands.getRecentMessages`) para compor a notificação de saída do bot: `ravena.chat.id`, `ravena.group.recent_messages_count` |
| `bicho bet.place` | INTERNAL | Registro de aposta no Jogo do Bicho: `ravena.user.id`, `ravena.chat.id`, `ravena.bicho.bet_id`, `ravena.bicho.modality`, `ravena.bicho.scope`, `ravena.bicho.amount`, `ravena.bicho.draw_date`, `app.outcome`/`app.reject.reason` (bicho_disabled, invalid_args, bet_below_min, bet_above_max, draw_closed, max_bets_exceeded, insufficient_balance), repetidos no span `command bicho` |
| `bicho draw.run` | INTERNAL | Execução do sorteio diário e liquidação de apostas (também a rotina das 19:00 que fecha extrações de dias anteriores com aposta aberta): `ravena.bicho.draw_date`, `ravena.bicho.total_bets`, `ravena.bicho.total_amount`, `ravena.bicho.total_payout`, `ravena.bicho.winners_count` |
| `bicho draw.broadcast` | INTERNAL | Anúncio do resultado oficial no `GRUPO_ANUNCIOS` pelo bot de broadcast (ravenavip): `ravena.bicho.broadcast.bot_id`, `ravena.bicho.broadcast.chat.id`, `ravena.bicho.broadcast.sent` |
| `instance config.save` | INTERNAL | Grava o `bots.json` numa fila (um writer por vez, `src/BotAPI/services/botsConfig.js`), disparada pelo painel `/admin` (`POST /api/bots`) e pela configuração do gerente (`POST /qrcode-config/:botId`). `ravena.instance.config.source` (`admin`, `manager`). Sem nome de instância, sem valor de campo e sem senha |
| `GET /qrcode-config/:botId` / `POST /qrcode-config/:botId` (atributos extras) | SERVER | Página `/qrcode/:botId`: ler e salvar a configuração allowlisted da própria instância. Recusas com 400/404: `app.outcome=rejected` + `app.reject.reason` (`not_in_bots`, `invalid_body`, `empty_patch`, `field_not_allowed`, `invalid_value`). Gravação aceita: `ravena.instance.config.fields` (quantidade de campos aplicados) |
| `GET /qrcode/:botId` (atributos extras) | SERVER | Página de pareamento do gerente. Instância sem `managementUser`/`managementPW` próprios responde 403 com um aviso: `app.outcome=rejected` + `app.reject.reason=no_manager_credentials`. As chamadas da página usam um token curto no `Authorization: Bearer`, que nunca entra em atributo |
| `command mu-roll` / `command mu-rollm` / `command mu-rollf` (atributos extras) | INTERNAL | `ravena.waifu.married_refunded_count` (inteiro: rolls devolvidos por casado no lote), `ravena.waifu.soulmate_bonus_rolls` (inteiro: rolls grátis somados por soulmate no lote) e `ravena.waifu.refund_rerolls` (inteiro: rolls devolvidos que já viraram rolls extras dentro do mesmo lote) |
| `command mu-loja` / `command mu-inventario` / `command mu-usar` (atributos extras) | INTERNAL | `ravena.waifu.shop.action` (`list`/`buy`/`use`), `ravena.waifu.shop.item_id`, `ravena.waifu.shop.quantity`, `ravena.waifu.shop.inventory_consumables` e `app.outcome=rejected` + `app.reject.reason` em recusas esperadas (saldo, limite semanal, item/personagem ausente ou ambíguo). Nos drops de jogos: `ravena.slots.waifu_shop_items_won` (`command slots`) e `ravena.pesca.waifu_shop_item_won` (`command pescar`/`pesca-rede`) |
| `youtube search` | INTERNAL | busca de vídeos no YouTube via `youtube-search-api` (`SocialMediaDownloader.js` no `!yt` sem URL e `YoutubeDownloader.searchYoutubeVideo`). `ravena.youtube.search.source` (`smd`/`downloader`), `ravena.youtube.search.limit`, `ravena.youtube.search.results`; sem resultados grava `app.outcome=rejected` + `app.reject.reason=not_found`. Nunca leva o termo buscado |
| `youtube download` | INTERNAL | retry/rotação de client no download de mídia do YouTube (`downloadWithRetry` em `YoutubeDownloader.js`, usado por `!yt`/`!sr` e pela reação de download). `ravena.youtube.download.type` (`audio`/`video`), `ravena.youtube.download.attempt`/`.attempts`, `ravena.youtube.download.client`, `app.outcome` (ok/rejected/error) e `app.reject.reason=age_restricted` na restrição de idade. Nunca leva URL nem termo buscado |

**Resultado do comando quando o microsserviço rejeita.** Os hooks de HTTP ligam cada chamada ao waifuletes/Jardim ao span do comando. Se o código do comando não definiu `app.outcome`, vale a última resposta de parceiro a uma **operação mutável** (POST/PUT/PATCH/DELETE). Se o comando só fez leituras, vale a última resposta:
- 4xx → `rejected` + `downstream_<status>`;
- 5xx ou erro de rede → `error`;
- 2xx → `ok`.

Assim, uma pré-checagem recusada seguida da ação OK não marca o comando (ex.: `kakera/daily` antes do roll). Já uma ação recusada seguida de leituras marca (ex.: colheita recusada e depois `harvest-totals`). Os atributos `ravena.downstream.last_action`, `last_action_status`, `failures` e `calls` mostram o detalhe.

`/api/market/transfer` grava motivos específicos: `insufficient_runas`, `insufficient_petalitas`, `insufficient_farm_item`, `same_user`, `invalid_*`, `buff_*`, `farm_validation_failed`. As duas rotas do mercado também gravam o resultado dos 401/429 dos guards.

`app.outcome` e `app.reject.reason` são comuns aos 3 serviços e viram dimensões das métricas RED. Rejeição de negócio esperada (cooldown, saldo, limite) **não** é erro: o span fica sem status ERROR e recebe `app.outcome=rejected`. Exceções inesperadas recebem status ERROR, `error.type` e o evento `exception`.

## 4. Segurança e dados pessoais

**O que entra nos traces:** o **ID do usuário** (telefone no WhatsApp, ID numérico no Telegram/Discord) e o **ID do grupo/chat**, para poder investigar uma reclamação ou um erro de um jogador. Por isso **a stack de observabilidade guarda dado pessoal e não pode ficar exposta**:

- **Tudo só no host.** UIs em `127.0.0.1` (fixo no compose) e collector em `127.0.0.1`/`172.17.0.1`. Nada de `0.0.0.0`, port-forward no roteador, proxy reverso público ou túnel (Cloudflare, ngrok) para essas portas. O Jaeger **não tem login**: quem alcança a 16686 vê todos os traces.
- **Acesso remoto só por túnel SSH:**
  ```bash
  ssh -L 16686:127.0.0.1:16686 -L 3001:127.0.0.1:3001 usuario@servidor
  # depois: http://localhost:16686 (Jaeger) e http://localhost:3001 (Grafana)
  ```
- **Grafana:** sem acesso anônimo, sem cadastro, senha do admin obrigatória (`GRAFANA_ADMIN_PASSWORD`).
- **Conferir depois de subir:** `ss -ltnp | grep -E '4318|16686|3001|9091'` deve mostrar só `127.0.0.1` ou `172.17.0.1`.
- **Retenção:** os IDs ficam no volume `jaeger-badger` pelo tempo de `JAEGER_RETENTION` (padrão 7 dias). Para apagar tudo: `docker compose -f observability/docker-compose.yml down` e `docker volume rm ravena-observability_jaeger-badger`. As métricas do Prometheus não têm IDs.
- **Não exportar os dados:** não cole IDs de traces com telefone em issue, chat ou log público; prints do Jaeger mostram os atributos.

**Nunca** entram em atributo, nome de span, evento ou baggage:
- nome ou apelido;
- texto de mensagem ou argumentos de comando;
- prompt ou resposta de LLM (o conteúdo GenAI é opt-in e fica desligado);
- tokens, chaves, segredos ou headers de autenticação.

A auditoria de comandos de admin (`g-*` e `sa-*`, permitidos ou bloqueados) **não entra na telemetria**: o `AdminAuditService` (`src/services/AdminAuditService.js`) guarda em `admin_audit.db` com retenção de 60 dias, e admins consultam com `!g-audit` no grupo.

Regras que valem para os spans:
- **IDs só em atributos próprios**, via `userIdAttr()`/`chatIdAttr()` de `src/telemetry/index.js`, nunca no nome do span (o nome vira dimensão de métrica).
- **URLs e exceções:** query string removida e token de bot do Telegram mascarado já no SDK, em URL e em mensagem/stack de `recordError` (`src/utils/maskTelegramToken.js`, o mesmo do `Logger`).
- **Caminho com o que o usuário digitou:** `src/telemetry/sanitizePath.js` troca, já no SDK, os trechos de caminho que carregam entrada do usuário ou segredo, por host da API: nick do Fortnite (`/account/displayName/{user}`, `/stats/{id}`), Riot ID e PUUID (`/by-riot-id/{user}/{tag}`, `/by-puuid/{id}`), MMR e rank (`/mmr/{user}/{tag}`, `/api/rank/{user}/{tag}`), placa e chave (`/consulta/{placa}/***`), e nas rotas da BotAPI o token do `/manage/{token}` e o nome em `/api/donates/detail/{user}`. API de consulta nova com nick no caminho entra na tabela `USER_INPUT_SEGMENTS` desse arquivo, com caso em `src/testing/test_telemetry_sanitize_path.js`.
- **Rede de segurança no collector** (`transform/pii`, `attributes/pii`):
  - mascara sequências de ≥ 6 dígitos (`{n}`) em URLs, rotas, nomes de span e mensagens/stack de exceção (o ID fica só nos atributos `*.id`);
  - mascara tokens do Telegram, `key=`/`token=`/`auth=` e argumentos de comandos Redis;
  - apaga headers de auth e `user.*`/`enduser.id`.
- **Baggage não é usado**, porque ele se propaga para todos os serviços downstream.

### Achar os traces de um usuário ou grupo

Mesmo formato nos 3 serviços:
- **usuário:** ID sem sufixo, cortado no primeiro `@` e no primeiro `:` (`5511…@c.us`, `5511…:3@s.whatsapp.net` e `5511…` viram `5511…`) → `ravena.user.id`, `waifu.user.id`, `jds.user.id`. Também existem `ravena.from_user.id`/`to_user.id` e `jds.from_user.id`/`to_user.id` (transferências) e `waifu.buyer.id`/`seller.id` (mercado);
- **grupo/chat:** ID completo → `ravena.chat.id`, `waifu.group.id`.

No Jaeger: *Service* `ravena-ai`, *Tags* `ravena.user.id=5511999999999` (ou `waifu.user.id=…` / `jds.user.id=…`). No Grafana, a variável **`id`** (caixa de texto no topo) e os links "Traces do ID: …" abrem o Jaeger já filtrado no intervalo do dashboard.

Onde o ID aparece:
- na ravena, no span `chat.message process` de cada mensagem e no span SERVER de toda rota da BotAPI com `:userId`/`:groupId`, além de `/api/market/transfer` e do webhook de colheita;
- no waifuletes e no Jardim, no SERVER de toda rota com usuário e nos spans de negócio.

**LID:** quando o WhatsApp manda só o LID e a ravena não sabe o telefone, `ravena.user.id` é o LID. Se a mensagem traz os dois, o outro vai em `ravena.user.alt_id`. Uma mesma pessoa pode, então, aparecer com dois IDs até existir um ID interno unificado.

**Logs:** o `Logger` acrescenta `[trace_id=… span_id=…]` quando há span ativo. Os logs continuam só no `docker logs` e em `logs/`; não são exportados (os logs atuais têm IDs crus e não devem sair da máquina).

## 5. Como achar gargalos

**No Jaeger (http://localhost:16686):**
- **Comando lento:** Service `ravena-ai`, Operation `command mu-roll`, *Min Duration* `1s`. Abra o trace e ative **Critical Path**: o caminho em destaque é o que determina a duração.
- **Fila do LLM:** Operation `llm.request`; compare a duração com a do filho `chat <modelo>`. A diferença é fila, fallback ou retry (o atributo `ravena.llm.queue_wait_ms` e o evento `llm.dequeued` mostram a espera na fila).
- **Por que falhou:** Tags `error=true`, ou `app.outcome=error`; rejeições de negócio com `app.outcome=rejected` (veja `app.reject.reason`).
- **Jardim:** Service `jardim-das-sombras`, Operation `farm render`, Tags `jds.render.cache=miss`.
- **Mercado (3 serviços):** Service `waifuletes`, Operation `market offer.accept`. O trace desce até `POST /api/market/transfer` na ravena e `transfer` no Jardim.
- **SQLite:** Operation `sqlite SELECT <tabela>`. Em qualquer span de comando, compare `ravena.sqlite.total_ms` com a duração.
- **Aba Monitor:** RED dos spans SERVER por serviço e operação (taxa, erros, p95).
- **Comparar:** selecione dois traces da mesma operação → *Compare*.

**No Grafana (dashboard "Ravena — RED e gargalos"):**
- RED por serviço;
- top rotas por tempo total consumido (taxa × latência = onde vale otimizar);
- comandos por resultado e p95 por categoria;
- top 15 comandos mais lentos;
- LLM por modelo e fila;
- p95 do render do Jardim;
- event loop p99 e utilização (bloqueio por canvas/SQLite síncrono);
- Prisma por operação;
- saúde do pipeline (spans aceitos/recusados).

**PromQL úteis (Prometheus em http://localhost:9091):**

```promql
# p95 por comando nos últimos 30 min
histogram_quantile(0.95, sum by (le, span_name) (rate(traces_span_metrics_duration_milliseconds_bucket{service_name="ravena-ai", span_name=~"command .*"}[30m])))
# taxa de rejeição por motivo
sum by (app_outcome) (rate(traces_span_metrics_calls_total{span_name=~"command .*"}[30m]))
# tokens: some gen_ai.usage.* nos traces; as métricas RED não carregam tokens (seria cardinalidade alta)
```

**Logs ↔ trace:** `docker logs ravena-ai 2>&1 | grep <trace_id>`.

**Gerar tráfego de teste** (usuários e grupos falsos, nada é enviado a terceiros). Por padrão não chama IA. `--com-ia` inclui uma única vez `!mu-casar` (foto do casal: bonsai + LLM) e `!ai`, que usam os serviços remotos de IA; não use isso para volume:

```bash
docker compose exec ravena-ai node --require ./src/telemetry/otel.js src/testing/otel_traffic.js 2
```

## 6. Amostragem e volume

Amostra **100%** (`parentbased_always_on`), porque o volume do homelab é baixo e o spanmetrics só é fiel com 100%. O tamanho é controlado pela retenção. Se o volume crescer, use tail sampling no collector (manter erros e lentos, mais 10% do resto), com o `tailsamplingprocessor` do contrib.

## 7. Limitações conhecidas

- **WhatsApp (whatsgoapi, Go):** não instrumentado. O trace de WA começa no webhook HTTP da ravena. Para continuar o trace a partir do Go: `otelhttp.NewHandler` no servidor e `otelhttp.NewTransport` no cliente que chama o webhook, com `req.WithContext(ctx)` (pacote `go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp`).
- **Fire-and-forget:** com a telemetria ligada, `chat.message process` espera os comandos e respostas disparados sem `await` antes de terminar (teto de 120 s), então a duração do span da mensagem é o fim a fim. Trabalho agendado depois disso (`setTimeout`, crons) não entra no trace; a exceção é o casamento agendado, que abre o próprio trace (`waifu marry.scheduled`).
- **Sem cobertura:** `impit` (cliente HTTP em Rust), WebSocket do ComfyUI e processos filhos (ffmpeg, yt-dlp) não geram spans automáticos.
- **Jaeger:** não rastreia as próprias consultas (`enable_tracing: false`). O Badger não apaga por serviço; um serviço de teste some só quando o TTL expira.
- **Grafana sem traces:** o datasource Jaeger do Grafana não funciona com o Jaeger 2.23 (API de busca legada removida). Os traces ficam na UI do Jaeger, e o dashboard tem link para ela.

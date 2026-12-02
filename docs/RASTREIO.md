# Rastreio de encomendas

Configure `CORREIOS_API` com a URL base de uma API customizada compatível. Não é o endereço do site dos Correios. Sem configuração, os comandos continuam registrados e explicam a indisponibilidade.

## Contrato da API

- `POST /track`, JSON `{ "code": "AA123456789BR" }`: aceita o cadastro; falha impede confirmação local de cadastro.
- `GET /fetch/AA123456789BR`: JSON com `events` ordenados do mais recente para o mais antigo. Cada evento tem `descricao` (string), `dtHrCriado.date` (string), e opcionalmente `unidade.endereco.cidade` / `uf`.
- `POST /untrack`, mesmo JSON de cadastro: encerra acompanhamento externo quando não há mais conversas acompanhando o código.
- `404` ou `events: []` significa ausência de informações, sem excluir o cadastro. Outros erros preservam o último status e são sinalizados na listagem.
- A entrega é reconhecida somente pelo status explícito `Objeto entregue ao destinatário` (normalizando maiúsculas, acentos e ponto final). Outros textos exigem mapeamento explícito após verificar o contrato do provedor; não usar busca pela palavra `entregue`.

## Operação

Use `!rastreio-add AA123456789BR Teclado`, `!rastreio` e `!rastreio-del AA123456789BR`. Os nomes `!correios*` continuam funcionando. A lista é compartilhada por conversa, inclusive no privado.

Ao conectar, cada processo registra um único cron `0 9,15 * * *` no fuso `America/Sao_Paulo`. Bots reconectados atualizam sua referência sem duplicar o cron. Cada rastreio guarda o bot que o cadastrou; cadastros legados sem dono são adotados pelo primeiro bot conectado. Um processo deve ser responsável pelo banco `correios.db`: não compartilhar esse arquivo entre réplicas independentes do bot.

Consulta manual e agendamento são serializados no processo. Só rastreios ativos consultam a API; entregas com avisos pendentes tentam apenas o envio. A entrega e seu aviso são gravados juntos antes do envio. Falhas de envio preservam o aviso para o próximo horário ou consulta; aceitação limpa o aviso. Como em outros envios sem chave de idempotência da plataforma, uma interrupção entre aceitação do envio e confirmação no banco pode repetir o aviso.

O SQLite `data/sqlites/correios.db` deve estar em armazenamento persistente. A migração adiciona colunas à tabela `tracks` sem remover cadastros. Registros entregues permanecem arquivados e não aparecem na lista ativa; `!rastreio-del` também pode apagá-los.

## Validação

`node --require ./src/testing/guard-unit.js --test src/testing/test_correios_commands.js`, dentro de Docker, valida os comandos, aliases, migração, persistência em arquivo temporário, relógio do cron, API indisponível, estados sem entrega, envio bloqueado, retry após reinício e concorrência. HTTP, agendamento e envio são simulados; SQLite é real. O teste integra `npm test` e `npm run test:ci` pela descoberta automática `test_*.js`.

O cenário de segurança de PV em `src/testing/integration/test_pv_safety_and_vcard.js` mantém o aviso pendente quando o destinatário não tem interação prévia.

Registro pós-deploy: não se aplica (sem impacto na economia).

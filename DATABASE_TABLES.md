# DATABASE_TABLES.md

Mapa visual e descrição de todos os bancos de dados SQLite do sistema.
Localização: `data/sqlites/`

---

## Visão Geral

```mermaid
graph TD
    subgraph CORE ["🧠 Core (core.db)"]
        groups["groups\nConfigurações de grupo"]
        donations["donations\nDoações"]
        pending_joins["pending_joins\nConvites pendentes"]
        soft_blocks["soft_blocks\nBloqueios suaves"]
        blocked_invites["blocked_invites\nInvites banidos"]
        local_blocks["local_blocks\nBloqueios locais"]
        known_spammers["known_spammers\nSpammers conhecidos"]
        global_nicks["global_nicks\nApelidos globais de usuários"]
        status_announcements["status_announcements\nAvisos públicos de status"]
    end

    subgraph CMDS ["💬 Comandos (custom_commands.db)"]
        custom_commands["custom_commands\nComandos criados por admins"]
    end

    subgraph REPORTS ["📊 Relatórios (load_reports.db)"]
        load_reports["load_reports\nMétricas de performance"]
    end

    subgraph FISHING ["🎣 Pesca (fishing.db)"]
        fishing_users["fishing_users\nPerfil global do pescador"]
        fishing_group_stats["fishing_group_stats\nEstatísticas por grupo"]
        fishing_inventory["fishing_inventory\nInventário de peixes"]
        fishing_group_stats_history["fishing_group_stats_history\nHistórico de temporadas"]
    end

    subgraph GAMES ["🎮 Jogos"]
        bicho["bicho.db → bicho_config, bicho_draws, bicho_bets, bicho_subscriptions"]
        slots["slots.db → slots_users, slots_group_stats"]
        tarot["tarot.db → tarot_users"]
        pinto["pinto.db → pinto_users, pinto_group_stats"]
        anagram["anagrama.db → anagram_game, anagram_scores"]
        logic["logic_game.db → logic_users"]
        roleta["roleta.db → roleta_users"]
        sorteios["sorteios.db → sorteios, sorteio_participants"]
    end

    subgraph SOCIAL ["📣 Social & Conteúdo"]
        ranking["msgranking.db → ranking"]
        summaries["summaries.db → group_summaries"]
        memory["memory.db → Ravena Memory Engine (RME)"]
        sillies["sillies.db → silly_interactions"]
        stream["stream_monitor.db → monitored_streams, stream_alerts"]
        ytchannels["ytchannels.db → channels, last_videos"]
        munews["munews.db → news_sources, posted_news"]
    end

    subgraph UTILS ["⚙️ Utilitários"]
        cache["cache.db → cache_entries"]
        translation_cache["translation-cache.db → translations"]
        video_cache["video_cache.db → cached_videos"]
        cmd_usage["cmd_usage.db → cmd_usage_log"]
        admin_audit["admin_audit.db → admin_audit_log"]
        cooldowns["cooldowns.db → cooldowns"]
        llm_stats["llm_stats.db → usage_stats"]
        media_stats["media_stats.db → comfy_stats, speech_transcription_stats"]
        files["files.db → managed_files"]
        lists["lists.db → user_lists"]
        lembretes["lembretes.db → lembretes"]
        greeted["greeted_users.db → greeted_users"]
        skip_groups["skip_groups.db → skip_groups"]
        web_mgmt["web_management.db → sessions, users"]
        anon_msgs["anon_msgs.db → anonymous_messages"]
        correios["correios.db → tracked_packages"]
        food_tracker["food_tracker.db → food_logs"]
        horoscopo["horoscopo.db → horoscopo_cache"]
        placas["placas.db → placas_cache"]
        copa_seguir["copa_seguir.db → copa_seguindo"]
        pv_users["pv_users.db → pv_users"]
    end
```

---

## 🧠 core.db

Banco central do bot. Gerenciado por `CoreRepository.js` via `better-sqlite3`.

### `groups`
Configuração completa de cada grupo onde o bot está presente.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | TEXT PK | JID do grupo (ex: `120363...@g.us`) |
| `name` | TEXT | Nome sanitizado do grupo |
| `titulo` | TEXT | Título original do grupo no WhatsApp |
| `descricao` | TEXT | Descrição do grupo |
| `prefix` | TEXT | Prefixo de comandos (padrão: `!`) |
| `paused` | INTEGER | Bot pausado neste grupo (0/1) |
| `filters` | TEXT (JSON) | Filtros ativos: links, nsfw, palavras |
| `greetings` / `farewells` | TEXT (JSON) | Mensagens de entrada/saída |
| `interact` | TEXT (JSON) | Config de interação autônoma |
| `nicks` | TEXT (JSON) | Apelidos de membros |
| `warnings` | TEXT (JSON) | Advertências de membros |
| `custom_ai_prompt` | TEXT (JSON) | Personalidade da IA para o grupo |
| `muted_commands` | TEXT (JSON) | Comandos silenciados |
| `command_limits` | TEXT (JSON) | Limites de frequência `[{command, maxUses, hours, scope: "global"\|"user", ignoreAdmins}]` (!g-painel > Comandos > Editar frequência) |
| `webhooks` | TEXT (JSON) | Webhooks configurados |
| `twitch` / `youtube` / `kick` / `tiktok` | TEXT (JSON) | Canais monitorados |
| `bot_not_in_group` | TEXT (JSON) | Lista de bot_ids que não participam deste grupo |
| `bots_in_group` | TEXT (JSON) | Últimos bot_ids vistos no grupo. Só `setBotInGroup()` grava (a cada mudança: mensagem no grupo ou entrada do próprio bot põe, saída dele tira); `saveGroup()` não toca. `NULL` ou conteúdo que não é lista JSON = nenhum bot visto, e a próxima gravação conserta. Depois de `SQLITE_BUSY`, só volta a pôr bots após 1 minuto; a saída não espera. Bot desconectado, banido, renomeado ou removido continua na lista com o id antigo. No Discord cada canal ou tópico é um grupo e o servidor não entra; sair do servidor tira só os canais e tópicos dele que estão no cache. Leia por `getGroups()` (`botsInGroup`) ou `getGroupIdsByBot()`; o `Group` do cache não carrega o campo |
| `minecraft_server` | TEXT (JSON) | Servidor de Minecraft do grupo `{host, port}` (`!configurar-servidor` / `!servidor`) |
| `json_data` | TEXT | **Legado** — mantido como fallback (Fase 4 remove) |

### `donations`
Registro de doações recebidas.

| Coluna | Tipo | Descrição |
|---|---|---|
| `name` | TEXT PK | Nome do doador |
| `valor` | REAL | Total acumulado doado (R$) |
| `numero` | TEXT | Telefone do doador |
| `timestamp` | INTEGER | Data da última doação (ms) |
| `historico` | TEXT (JSON) | Array de `{ts, valor}` por doação |

### `pending_joins`
Convites de grupo criados pelo bot aguardando uso.

| Coluna | Tipo | Descrição |
|---|---|---|
| `code` | TEXT PK | Código do convite |
| `author_id` | TEXT | JID de quem solicitou |
| `author_name` | TEXT | Nome de quem solicitou |
| `timestamp` | INTEGER | Data de criação (ms) |

### `soft_blocks`
Usuários com permissões restritas pelo operador.

| Coluna | Tipo | Descrição |
|---|---|---|
| `number` | TEXT PK | Número de telefone |
| `block_invites` | INTEGER | Bloquear envio de convites (0/1) |

### `blocked_invites`
Convites ou JIDs banidos permanentemente.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `code` | TEXT | Código do convite banido |
| `jid` | TEXT | JID banido |
| `timestamp` | INTEGER | Data do banimento (ms) |

### `local_blocks`
Números ou LIDs bloqueados localmente que o bot ignora completamente.

| Coluna | Tipo | Descrição |
|---|---|---|
| `number` | TEXT PK | Número de telefone ou LID (sem @c.us/@s.w.net) |
| `timestamp` | INTEGER | Data do bloqueio (ms) |

### `known_spammers`
Lista persistente de spammers conhecidos gerenciada por SuperAdmin e monitorada pelo `EventHandler`.

| Coluna | Tipo | Descrição |
|---|---|---|
| `number` | TEXT PK | Número de telefone limpo (apenas dígitos) |
| `reason` | TEXT | Motivo do cadastro como spammer |
| `added_by` | TEXT | Identificador do SuperAdmin que adicionou |
| `timestamp` | INTEGER | Data do cadastro (ms) |

### `global_nicks`
Apelidos globais de usuários definidos via PV, utilizados como fallback em qualquer grupo.

| Coluna | Tipo | Descrição |
|---|---|---|
| `user_id` | TEXT PK | Número de telefone limpo ou JID do usuário |
| `nickname` | TEXT | Apelido global definido |
| `updated_at` | INTEGER | Timestamp da última alteração (Unix epoch em segundos) |

### `invite_history`
Histórico completo de convites de grupo recebidos pelo bot.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `invite_code` | TEXT | Código do convite do WhatsApp |
| `group_jid` | TEXT | JID do grupo associado (pode ser nulo) |
| `author_id` | TEXT | JID/número do solicitante do convite |
| `author_name` | TEXT | Nome/pushname do solicitante |
| `timestamp` | INTEGER | Data em que o convite foi enviado (ms) |
| `reason` | TEXT | Motivo fornecido para adicionar o bot |
| `json_data` | TEXT | Objeto JSON completo do convite |

### `group_membership_periods`
Histórico de estadias (períodos em que o bot entrou e saiu) de grupos.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `group_jid` | TEXT | JID do grupo associado |
| `group_name` | TEXT | Nome do grupo associado |
| `join_timestamp` | INTEGER | Data de entrada no grupo (ms, nulo se desconhecido) |
| `leave_timestamp` | INTEGER | Data de saída do grupo (ms, nulo se ainda estiver no grupo) |
| `duration` | INTEGER | Duração da estadia no grupo (ms, nulo se ainda ativo) |
| `join_responsible` | TEXT | Dados em JSON de quem adicionou o bot (nulo se desconhecido) |
| `leave_responsible` | TEXT | Dados em JSON de quem removeu o bot (nulo se ativo/desconhecido) |
| `json_data` | TEXT | Objeto JSON completo do período |

### `status_announcements`
Avisos e comunicados de status exibidos no topo do endpoint `/status` e no comando `!status`.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `message` | TEXT | Texto do aviso (suporta formatação WhatsApp: *negrito*, _itálico_, ~tachado~, emojis, quebras) |
| `created_at` | INTEGER | Timestamp da criação (ms) |
| `expires_at` | INTEGER | Timestamp da expiração (ms) |
| `created_by` | TEXT | Identificador do criador ('admin') |

---

## 💬 custom_commands.db

Banco dedicado a comandos customizados criados por admins de grupos.

### `custom_commands`

| Coluna | Tipo | Descrição |
|---|---|---|
| `group_id` | TEXT PK | JID do grupo |
| `trigger` | TEXT PK | Texto que aciona o comando |
| `responses` | TEXT (JSON) | Array de respostas possíveis |
| `admin_only` | INTEGER | Só admins podem usar (0/1) |
| `active` | INTEGER | Comando ativo (0/1) |
| `deleted` | INTEGER | Soft-delete (0/1) |
| `count` | INTEGER | Número de usos |
| `last_used` | INTEGER | Último uso (ms) |
| `created_by` | TEXT | JID de quem criou |
| `created_at` | INTEGER | Data de criação (ms) |

---

## 🔐 accounts.db

Contas do hub (`src/services/AccountService.js`). Senha só como hash `scrypt`, token de sessão e código do `!hub` só como SHA-256.

### `accounts`

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | TEXT PK | UUID da conta |
| `username` | TEXT UNIQUE | Usuário, `[a-z0-9_]{3,20}` |
| `password_hash` | TEXT | `scrypt$N$r$p$sal$hash` |
| `created_at` / `updated_at` / `last_login_at` | INTEGER | ms |

### `account_identities`

| Coluna | Tipo | Descrição |
|---|---|---|
| `platform` | TEXT PK | `whatsapp`, `telegram` ou `discord` |
| `platform_id` | TEXT PK | Número (só dígitos) ou ID da plataforma |
| `account_id` | TEXT | Conta dona. Uma plataforma de cada tipo por conta |
| `linked_at` | INTEGER | ms |

O vínculo da conta e o do `!vincular` são o mesmo: com WhatsApp e Telegram/Discord na mesma conta, o serviço grava o par em `linked_accounts.db`, que é o que os jogos consultam. Um par que já existia no `!vincular` entra na conta quando o WhatsApp ou a outra plataforma entra, e o `!vincular`/`!desvincular` também põem e tiram a plataforma da conta. Criar conta exige o link do `!hub` (pelo menos um vínculo), e o último vínculo não sai.

### `account_sessions`

| Coluna | Tipo | Descrição |
|---|---|---|
| `token_hash` | TEXT PK | SHA-256 do token do cookie `ravena_account` |
| `account_id` | TEXT | Conta |
| `created_at` / `last_seen_at` / `expires_at` | INTEGER | Sessão de 14 dias, renovada no uso |

### `account_codes`

| Coluna | Tipo | Descrição |
|---|---|---|
| `code_hash` | TEXT PK | SHA-256 do código do link do `!hub` (uso único, 10 minutos) |
| `platform` / `platform_id` | TEXT | Quem pediu o link |
| `created_at` / `expires_at` | INTEGER | ms |

### `account_jobs`

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | TEXT PK | UUID do pedido |
| `account_id` | TEXT | Conta que pediu |
| `kind` | TEXT | `erase` (apagar tudo) ou `principal` (escolher a conta principal) |
| `payload` | TEXT | JSON. No `principal`, a plataforma escolhida e os passos (`erase` de cada id descartado e `move` do escolhido para o WhatsApp) |
| `status` | TEXT | `scheduled`, `running`, `done`, `failed` (tenta de novo em 10 min), `stuck` (parou depois de 12 tentativas) ou `cancelled` |
| `steps_done` | TEXT | JSON com os passos já feitos (`<op>:<id>:<local\|waifuletes\|jardim>` e `account`), para retomar sem repetir |
| `run_after` | INTEGER | ms. No `erase`, o pedido mais 7 dias |
| `attempts` / `last_error` | INTEGER / TEXT | Tentativas e o último erro |
| `created_at` / `updated_at` | INTEGER | ms |

O que cada passo apaga ou move na ravena está em `src/services/UserDataService.js` (`STORES`); o que fica de propósito, com o motivo, em `KEPT`. O teste `test_user_data` falha quando aparece tabela com coluna de usuário fora das duas listas.

### `account_ips`

| Coluna | Tipo | Descrição |
|---|---|---|
| `account_id` | TEXT PK | Conta |
| `ip` | TEXT PK | IP do acesso: `CF-Connecting-IP` da Cloudflare ou, sem ele, `req.ip` |
| `first_seen_at` / `last_seen_at` | INTEGER | ms. Linhas sem acesso há 180 dias são apagadas |
| `hits` | INTEGER | Acessos, contando no máximo um a cada 10 minutos |

Registro de acesso para a segurança da conta. O IP nunca vai para log nem telemetria.

---

## 📊 load_reports.db

Métricas de performance do bot por período.

### `load_reports`

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `bot_id` | TEXT | ID do bot instância |
| `timestamp_start` | INTEGER | Início do período (ms) |
| `timestamp_end` | INTEGER | Fim do período (ms) |
| `duration` | REAL | Duração em segundos |
| `recv_private` / `recv_group` | INTEGER | Mensagens recebidas |
| `sent_private` / `sent_group` | INTEGER | Mensagens enviadas |
| `msgs_per_hour` | REAL | Throughput |
| `resp_avg` / `resp_max` | REAL | Tempo de resposta (ms) |
| `resp_count` | INTEGER | Amostras de tempo de resposta |

---

## 🛡️ admin_audit.db

Auditoria de comandos de admin (gerenciamento `g-*` e super admin `sa-*`), registrada pelo `AdminAuditService` (`src/services/AdminAuditService.js`). Guardar auditoria nunca quebra o comando (gravação fire-and-forget). Retenção de 60 dias: purge no startup e diário apaga registros mais velhos.

### `admin_audit_log`

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `timestamp` | INTEGER | Quando a tentativa aconteceu (ms) |
| `bot_id` | TEXT | Bot que processou o comando |
| `group_id` | TEXT | Grupo alvo (null em comandos sa em PV) |
| `command` | TEXT | Nome do comando sem o prefixo `g-`/`sa-` (truncado em 200 chars) |
| `args` | TEXT | Argumentos crus, truncados em 200 chars |
| `user_id` | TEXT | Quem tentou usar o comando |
| `outcome` | TEXT | `allowed` ou `rejected` |
| `reject_reason` | TEXT | Motivo curto quando `rejected` (`not_admin`, `not_superadmin`, `unknown_command`) |
| `origin` | TEXT | `group` (digitado no grupo) ou `pv` (via g-manage) |

Índice: `(group_id, timestamp)`. Consulta via `!g-audit [comando]` (só admins do grupo).

---

## 🎣 fishing.db

Jogo de pesca completo com temporadas por grupo.

### `fishing_users`
Perfil global do pescador (todas os grupos somados).

| Coluna | Tipo | Descrição |
|---|---|---|
| `user_id` | TEXT PK | JID do usuário |
| `name` | TEXT | Nome |
| `baits` | INTEGER | Iscas disponíveis |
| `total_weight` | REAL | Peso total pescado |
| `total_catches` | INTEGER | Total de pescarias |
| `best_fish_name` | TEXT | Nome do maior peixe |
| `best_fish_weight` | REAL | Peso do maior peixe |
| `best_fish_emoji` | TEXT | Emoji do maior peixe |

### `fishing_group_stats`
Estatísticas do pescador por grupo (temporada atual).

| Coluna | Tipo | Descrição |
|---|---|---|
| `group_id` | TEXT PK | JID do grupo |
| `user_id` | TEXT PK | JID do usuário |
| `catches` | INTEGER | Pescarias na temporada |
| `weight` | REAL | Peso na temporada |
| `best_fish_name` | TEXT | Maior peixe da temporada |

### `fishing_inventory`
Peixes individuais no inventário do usuário.

| Coluna | Tipo | Descrição |
|---|---|---|
| `user_id` | TEXT | JID do usuário |
| `name` | TEXT | Nome do peixe |
| `weight` | REAL | Peso (kg) |
| `is_rare` | INTEGER | Peixe raro (0/1) |
| `emoji` | TEXT | Emoji |
| `timestamp` | INTEGER | Data da pescaria (ms) |

### `fishing_group_stats_history`
Histórico de temporadas encerradas por grupo.

---

## 🎮 Jogos

### `bicho.db`
Jogo do Bicho tradicional em Runas (ᚱ).
Tabelas:
- `bicho_config`: Configurações dinâmicas de cotações, limites e horários de sorteio/corte editáveis via `/admin`.
- `bicho_draws`: Registro histórico das extrações diárias oficiais (5 milhares, total apostado, total pago e contagem de ganhadores). `status`: `RUNNING` enquanto liquida (a linha reserva a data e guarda os prêmios), `COMPLETED` depois.
- `bicho_bets`: Bilhetes de apostas registrados pelos usuários (`OPEN`, `WON`, `LOST`), valores, cotações e teto de pagamento.
- `bicho_subscriptions`: Legado (não é mais lido). Os avisos por grupo foram desligados; o resultado das 19:00 BRT sai só no `GRUPO_ANUNCIOS`.

### `fazenda.db`
Minigame Jardim das Sombras.

#### `fazenda_player_snapshots`
Snapshots das estatísticas dos jogadores para cálculo de deltas do resumo semanal.

| Coluna | Tipo | Descrição |
|---|---|---|
| `player_id` | TEXT PK | ID ou telefone do jogador |
| `total_planted` | INTEGER | Total de sementes plantadas no momento do snapshot |
| `total_harvested` | INTEGER | Total de colheitas realizadas no momento do snapshot |
| `total_withered` | INTEGER | Total de plantas apodrecidas no momento do snapshot |
| `coins` | INTEGER | Saldo de moedas no Jardim |
| `snapshot_at` | INTEGER PK | Timestamp da captura do snapshot (ms) |

#### `fazenda_cart_items`
Carrinho de compras diárias de cada jogador (`!faz-carrinho` / `!faz-comprar carrinho`). Persistente: comprar não esvazia o carrinho.

| Coluna | Tipo | Descrição |
|---|---|---|
| `user_id` | TEXT PK | ID do jogador (apenas dígitos, mesmo ID usado na API do Jardim) |
| `item_id` | TEXT PK | ID estável do item na loja (ex: `01_nightshade`, `blood_ruby`) |
| `item_name` | TEXT | Nome do item (cache de exibição) |
| `item_type` | TEXT | `seed` ou `consumable` (decorações não entram no carrinho) |
| `item_index` | INTEGER | Número do item na loja (cache de exibição) |
| `quantity` | INTEGER | Quantidade desejada por compra (limitada ao limite diário do item) |
| `created_at` | INTEGER | Quando o item entrou no carrinho (ms) — define a ordem de compra |
| `updated_at` | INTEGER | Última alteração da linha (ms) |

### `slots.db`
Caça-níqueis. Tabelas: `slots_users` (perfil do jogador), `slots_group_stats` (ranking por grupo).

### `tarot.db`
Tarot. Tabela: `tarot_users` — histórico de leituras por usuário.

### `pinto.db`
Jogo do Pinto.

#### `pinto_scores`
Placar atual dos membros do grupo.

| Coluna | Tipo | Descrição |
|---|---|---|
| `group_id` | TEXT PK | JID do grupo |
| `user_id` | TEXT PK | JID do usuário |
| `user_name` | TEXT | Nome do usuário |
| `flaccid` | REAL | Comprimento flácido (cm) |
| `erect` | REAL | Comprimento ereto (cm) |
| `girth` | REAL | Circunferência (cm) |
| `curvature` | REAL | Curvatura (-30 a 30 graus) |
| `score` | INTEGER | Pontuação final |
| `last_updated` | INTEGER | Timestamp do último teste (ms) |

#### `pinto_history`
Histórico de todas as jogadas.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `group_id` | TEXT | JID do grupo |
| `user_id` | TEXT | JID do usuário |
| `user_name` | TEXT | Nome do usuário |
| `flaccid` | REAL | Comprimento flácido (cm) |
| `erect` | REAL | Comprimento ereto (cm) |
| `girth` | REAL | Circunferência (cm) |
| `curvature` | REAL | Curvatura (-30 a 30 graus) |
| `score` | INTEGER | Pontuação final |
| `timestamp` | INTEGER | Timestamp da jogada (ms) |

### `anagrama.db`
Jogo de anagramas. Tabelas: `anagram_game` (partidas ativas), `anagram_scores`.

### `logic_game.db`
Sequência lógica. Tabela: `logic_users` — pontuações.

### `roleta.db`
Roleta Russa. Tabela: `roleta_users` — histórico de sobrevivências.

### `sorteios.db`
Sorteios ativos e passados.

#### `sorteios`
Informações básicas dos sorteios.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `group_id` | TEXT | JID do grupo (ex: `120363...@g.us`) |
| `title` | TEXT | Título do sorteio |
| `message_id` | TEXT | ID da mensagem inicial do sorteio para controle de reações |
| `status` | TEXT | Status: 'active' ou 'finished' |
| `created_at` | INTEGER | Timestamp de criação |
| `winner_id` | TEXT | JID do vencedor |
| `winner_name` | TEXT | Nome do vencedor |
| `creator_id` | TEXT | JID de quem criou o sorteio |

#### `sorteio_participants`
Participantes inscritos em sorteios ativos.

| Coluna | Tipo | Descrição |
|---|---|---|
| `sorteio_id` | INTEGER | ID do sorteio (FK) |
| `user_id` | TEXT | JID do participante |
| `user_name` | TEXT | Nome do participante |
| `joined_at` | INTEGER | Timestamp de inscrição |

---

## 📣 Social & Conteúdo

### `msgranking.db → ranking`
Contador de mensagens e timestamp de última atividade por usuário/grupo para ranking de faladores e atividade (`!faladores`, `!faladores-atividade`).

| Coluna | Tipo | Descrição |
|---|---|---|
| `chat_id` | TEXT PK | JID do grupo ou chat |
| `user_id` | TEXT PK | JID / número do usuário |
| `user_name` | TEXT | Nome / pushName do usuário |
| `message_count` | INTEGER | Quantidade de mensagens enviadas |
| `reaction_count` | INTEGER | Quantidade de reações enviadas |
| `last_message_at` | INTEGER | Timestamp (ms) da última mensagem ou reação |

### `summaries.db → group_summaries`
Resumos gerados por IA das conversas dos grupos (legado - em migração para `memory.db`).

### `memory.db` (Ravena Memory Engine - RME)
Banco de dados central de inteligência contínua, identidades e dossiês de pessoas e grupos.

#### `memory_identities`
Mapeamento de identidades por plataforma para um ID canônico único por pessoa.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `canonical_user_id` | TEXT | ID unificado da pessoa (ex: `wa_5511999999999` ou `tg_123456`) |
| `platform` | TEXT | Plataforma de mensageria ('whatsapp', 'telegram') |
| `platform_id` | TEXT | Identificador original ('5511...@s.whatsapp.net', '...@lid', '123456') |
| `id_type` | TEXT | Tipo de ID ('jid', 'lid', 'tg_id') |
| `display_name` | TEXT | Último pushname ou nome observado |
| `created_at` / `updated_at` | INTEGER | Timestamps de registro |

#### `memory_user_facts`
Fatos semânticos atômicos, curiosidades e traços de comportamento dos membros vetorizados via BGE-M3.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `canonical_user_id` | TEXT | ID unificado do membro |
| `fact_text` | TEXT | Fato atômico extraído pela IA |
| `category` | TEXT | Categoria ('hobby', 'work', 'preference', 'personality') |
| `confidence` | REAL | Nível de confiança da IA (0.0 a 1.0) |
| `embedding` | BLOB | Vetor de 1024 floats Float32Array (4096 bytes) do BGE-M3 |
| `source_type` / `source_id` | TEXT | Origem do fato ('group', 'pv') e ID de origem |
| `extracted_at` / `last_confirmed_at` | INTEGER | Timestamps de extração e confirmação |

#### `memory_group_profiles`
Dossiê vivo e cultura observada por grupo.

| Coluna | Tipo | Descrição |
|---|---|---|
| `group_id` | TEXT PK | JID ou ID do grupo |
| `platform` | TEXT | Plataforma ('whatsapp', 'telegram') |
| `title` | TEXT | Título do grupo |
| `vibe_summary` | TEXT | Atmosfera e dinâmica social do grupo |
| `frequent_topics` | TEXT (JSON) | Tópicos mais recorrentes debatidos |
| `latest_summary` | TEXT | Último resumo consolidado pré-computado (Rolling Summary) |
| `last_summarized_at` | INTEGER | Timestamp da última síntese |
| `messages_since_summary` | INTEGER | Quantidade de mensagens novas desde o último resumo |
| `average_problematic_score` | REAL | Média histórica de pontuação de risco (0 a 10) |

#### `memory_group_dossiers`
Histórico de análises de moderação com detecção de menores e evidências.

#### `memory_message_buffer`
Fila deslizante de mensagens recentes por grupo ou PV para interação imediata e destilação.

### `sillies.db → silly_interactions`
Interações cômicas automáticas do bot.

### `stream_monitor.db`
- `monitored_streams` — canais Twitch/YouTube/Kick monitorados
- `stream_alerts` — histórico de alertas enviados

### `ytchannels.db`
- `channels` — canais YouTube inscritos por grupo
- `last_videos` — cache dos últimos vídeos detectados

### `munews.db`
- `news_sources` — fontes de notícias configuradas
- `posted_news` — notícias já postadas (evita duplicatas)

---

## ⚙️ Utilitários

| Banco | Tabelas | Uso |
|---|---|---|
| `cache.db` | `cache_entries` | Cache genérico chave-valor com TTL |
| `translation-cache.db` | `translations` | Cache de traduções para não re-chamar a API |
| `video_cache.db` | `cached_videos` | Cache de downloads de vídeo |
| `cmd_usage.db` | `cmd_usage_log` | Log de uso de comandos (analytics) |
| `admin_audit.db` | `admin_audit_log` | Auditoria de comandos de admin (`g-*`/`sa-*`), com retenção de 60 dias (purge diário) |
| `cooldowns.db` | `cooldowns` | Rate limiting de comandos por usuário/grupo |
| `command_limits.db` | `command_limit_usage` | Usos de comandos com limite de frequência (janela deslizante; registros fora da janela são apagados a cada uso) |
| `copa_seguir.db` | `copa_seguindo` | Chats que seguem times da Copa 2026 para notificações em tempo real |
| `llm_stats.db` | `usage_stats` | Tokens consumidos por modelo de IA (com identificador de `api_user`) |
| `media_stats.db` | `comfy_stats`, `speech_transcription_stats`, `speech_generation_stats` | Uso de geração de imagem, transcrição e síntese de voz (com `api_user`) |
| `bonsai_stats.db` | `bonsai_stats` | Uso de geração de imagem Bonsai SDXL (com `api_user`) |
| `files.db` | `managed_files` | Arquivos gerenciados pelo FileManager |
| `lists_v2.db` | `lists`, `list_items`, `list_members`, `list_messages` | Listas de itens/compras e pessoas com checklist e rastreamento de mensagens |
| `lists.db` | `user_lists` | Listas legadas criadas por usuários nos grupos (migrado para `lists_v2.db`) |
| `lembretes.db` | `lembretes` | Lembretes agendados por usuário |
| `greeted_users.db` | `greeted_users` | Controle de saudação (evita repetição) |
| `skip_groups.db` | `skipped_groups` | Grupos ignorados onde o bot não participa ou excluídos de envios |
| `web_management.db` | `sessions`, `users` | Autenticação do painel web |
| `anon_msgs.db` | `anonymous_messages` | Histórico de mensagens anônimas |
| `correios.db` | `tracked_packages` | Rastreamento de encomendas Correios |
| `afk.db` | `afk_sessions` | Histórico e gerenciamento de status AFK (Away From Keyboard) por grupo |
| `food_tracker.db` | `food_logs` | Registro alimentar por usuário |

### `afk.db`
Banco de dados para o módulo de status AFK nos grupos.

#### `afk_sessions`
Armazena histórico de entradas e saídas de status AFK por membro e grupo.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `group_id` | TEXT | JID do grupo (ex: `120363...@g.us`) |
| `user_id` | TEXT | JID do celular do usuário (ex: `5511999999999@s.whatsapp.net`) |
| `user_lid` | TEXT | LID do usuário (ex: `123456789@lid`), se disponível |
| `user_name` | TEXT | Nome / pushname do usuário no grupo |
| `reason` | TEXT | Motivo informado ao entrar em AFK (opcional) |
| `entered_at` | INTEGER | Timestamp de entrada em AFK (ms) |
| `exited_at` | INTEGER | Timestamp de saída do AFK (ms, NULL se ativo) |
| `is_active` | INTEGER | Estado da sessão AFK (1=ativo, 0=encerrado) |
| `horoscopo.db` | `horoscopo_cache` | Cache de previsões astrológicas |
| `placas.db` | `placas_cache` | Cache de consultas de placas veiculares |
| `raffle_cache.db` | `raffle_cache` | Cache de informações e andamento de rifas/ações |
| `relacionamentos.db` | `relacionamentos` | Histórico e estatísticas de relacionamentos (namoros, casamentos, divórcios, traições e coisas) nos grupos |
| `grupo_agendamentos.db` | `grupo_agendamentos` | Agendamentos recorrentes e únicos de fechar/abrir grupos automaticamente |

### `grupo_agendamentos.db`
Banco de dados para agendamentos de abertura e fechamento automático de grupos do WhatsApp.

#### `grupo_agendamentos`
Armazena horários programados únicos e semanais por grupo.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | TEXT PK | Identificador curto por grupo ('A', 'B', ...) |
| `group_id` | TEXT PK | JID do grupo (ex: `120363...@g.us`) |
| `bot_id` | TEXT | ID da instância do bot responsável |
| `tipo` | TEXT | Ação a executar: 'fechar' ou 'abrir' |
| `hora` | INTEGER | Hora programada no fuso de Brasília (0-23) |
| `minuto` | INTEGER | Minuto programado no fuso de Brasília (0-59) |
| `dia_semana` | INTEGER | Dia da semana (0=domingo a 6=sábado, NULL para único) |
| `timestamp_unico` | INTEGER | Timestamp epoch ms para execução única (NULL para semanal) |
| `frase` | TEXT | Frase personalizada opcional enviada ao abrir/fechar |
| `ativo` | INTEGER | Estado do agendamento (1=ativo, 0=inativo/executado) |
| `criado_em` | INTEGER | Timestamp de criação |
| `executado_em` | INTEGER | Timestamp da última ou única execução |

### `relacionamentos.db`
Banco de dados para o módulo de relacionamentos nos grupos do WhatsApp.

#### `relacionamentos`
Armazena propostas e relacionamentos ativos ou terminados entre os participantes nos grupos.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `group_id` | TEXT | JID do grupo (ex: `120363...@g.us`) |
| `user1` | TEXT | JID do autor / proponente |
| `user2` | TEXT | JID da pessoa alvo |
| `tipo` | TEXT | Tipo de relacionamento: 'namoro', 'casamento', ou 'separar' (pedido de separação) |
| `status` | TEXT | Estado do relacionamento: 'pendente', 'ativo' ou 'terminado' |
| `criado_em` | INTEGER | Timestamp de criação/ativação do relacionamento |
| `terminado_em` | INTEGER | Timestamp de término (separação) |
| `coisas_count` | INTEGER | Contador de quantas vezes o casal coisou |
| `traicoes_count` | INTEGER | Contador de quantas vezes o autor traiu o cônjuge / parceiros |

### `skip_groups.db`
Banco de dados para controle de grupos ignorados ou dos quais o bot não participa.

#### `skipped_groups`
Armazena a relação de bots e grupos que devem ser ignorados em envios de mensagens e buscas de detalhes/contato.

| Coluna | Tipo | Descrição |
|---|---|---|
| `bot_id` | TEXT PK | Identificador da instância do bot (ex: 'rav-enculinha') |
| `group_id` | TEXT PK | JID do grupo ignorado/sem participação (ex: `120363...@g.us`) |

### `group_monitoring.db`
Banco de dados dedicado ao monitoramento de palavras, frases e regexes nos grupos, com captura de contexto (+5 / -5 mensagens).
Isolado de backups automáticos (`noBackup: true`) e com rotina noturna de limpeza ao atingir 2.5 GB.

#### `monitoring_rules`
Armazena as regras ativas de monitoramento por grupo (máximo de 15 regras por grupo).

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `group_id` | TEXT | JID do grupo (ex: `120363...@g.us`) |
| `type` | TEXT | Tipo de regra: 'word' ou 'regex' |
| `pattern` | TEXT | Palavra/frase ou expressão regular cadastrada |
| `created_at` | DATETIME | Data e hora de criação da regra |
| `created_by` | TEXT | JID ou número do autor que configurou |

#### `monitoring_occurrences`
Armazena as ocorrências capturadas quando uma mensagem bate com uma regra ativa.

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `group_id` | TEXT | JID do grupo |
| `rule_type` | TEXT | 'word' ou 'regex' |
| `pattern` | TEXT | Padrão coincidente |
| `trigger_message` | TEXT | Mensagem disparadora formatada |
| `author_name` | TEXT | Nome do remetente |
| `author_number` | TEXT | Telefone do remetente |
| `before_messages` | TEXT | JSON array com as 5 mensagens anteriores do contexto |
| `after_messages` | TEXT | JSON array com as 5 mensagens posteriores do contexto |
| `is_read` | INTEGER | Flag de visualização: 0 = não lida, 1 = lida |
| `created_at` | DATETIME | Data e hora de detecção |
| `completed_at` | DATETIME | Data e hora em que as 5 mensagens posteriores foram concluídas |

### `bank.db`
Banco de dados central do sistema econômico **RavenaBank** (moeda global Runas).

#### `bank_accounts`
Contas bancárias dos usuários com saldo de Runas e histórico acumulado.

| Coluna | Tipo | Descrição |
|---|---|---|
| `user_id` | TEXT PK | JID ou número do usuário |
| `runas` | REAL | Saldo atual de Runas |
| `total_deposited_runas` | REAL | Total histórico de Runas recebidas em depósitos |
| `total_withdrawn_runas` | REAL | Total histórico de Runas debitadas em saques |
| `created_at` | INTEGER | Timestamp de criação da conta (ms) |
| `updated_at` | INTEGER | Timestamp da última atualização (ms) |

#### `bank_daily_rates`
Histórico das cotações oficiais diárias recalculadas às 04:00 AM BRT.

| Coluna | Tipo | Descrição |
|---|---|---|
| `date` | TEXT PK | Data de vigência no formato `YYYY-MM-DD` |
| `runas_per_kg_fish` | REAL | Valor de 1 kg de peixe comum em Runas |
| `runas_per_zinthos` | REAL | Valor de 1 Zinthos em Runas |
| `runas_per_jardim_coin` | REAL | Valor de 1 Moeda do Jardim em Runas |
| `fish_multiplier` | REAL | Multiplicador de mercado aplicado à Pesca |
| `waifu_multiplier` | REAL | Multiplicador de mercado aplicado ao Waifuletes |
| `jardim_multiplier` | REAL | Multiplicador de mercado aplicado ao Jardim |
| `updated_at` | INTEGER | Timestamp da rotação cambial (ms) |

#### `bank_sessions`
Sessões autenticadas do web app com prazo de validade deslizante de 3 dias (`!banco-adm`).

| Coluna | Tipo | Descrição |
|---|---|---|
| `token` | TEXT PK | Token efémero seguro de autenticação (hex 48 chars) |
| `user_id` | TEXT | JID ou número do usuário associado |
| `created_at` | INTEGER | Timestamp de emissão (ms) |
| `last_accessed_at` | INTEGER | Timestamp do último acesso ou trade web (ms) |
| `expires_at` | INTEGER | Timestamp de expiração (renovado em +3 dias a cada acesso) |

#### `bank_transactions`
Histórico de transações de câmbio (depósitos e saques).

| Coluna | Tipo | Descrição |
|---|---|---|
| `id` | INTEGER PK | Auto-incremento |
| `user_id` | TEXT | JID ou número do usuário |
| `type` | TEXT | 'DEPOSIT' ou 'WITHDRAW' |
| `game` | TEXT | 'pesca', 'waifu', 'jardim', 'slots', 'fishing' (iscas) ou 'market'; em `BONUS` e ajuste, a origem: 'slots_prize', 'fishing_cap_*', 'donor_bonus', 'bonus', 'admin'. O filtro do admin junta 'fishing*' em Pesca e 'slots_prize' em Slots (`TX_GAME_GLOBS`) |
| `game_amount` | REAL | Quantidade do recurso do jogo envolvida |
| `runas_amount` | REAL | Quantidade de Runas movimentadas |
| `spread_rate` | REAL | Taxa percentual de spread aplicada (0.03 a 0.10) |
| `spread_fee_runas` | REAL | Valor em Runas destruído pelo spread deflacionário |
| `details_json` | TEXT | Metadados JSON adicionais da transação |
| `timestamp` | INTEGER | Timestamp da transação (ms) |

#### `bank_daily_quotas`
Rastreamento do consumo das cotas diárias de câmbio por usuário (reset às 04:00 AM).

| Coluna | Tipo | Descrição |
|---|---|---|
| `user_id` | TEXT | JID ou número do usuário |
| `date` | TEXT | Data da cota (`YYYY-MM-DD`) |
| `fish_kg_used` | REAL | Total de kg de peixe vendidos hoje (teto: 3.000 kg) |
| `zinthos_used` | REAL | Total de Zinthos convertidos hoje (teto: 15.000 Z) |
| `jardim_coins_used` | REAL | Total de Petalitas da Fazenda convertidas hoje (teto: 12.000 Ptl) |
| `runas_compra_used` | REAL | Total de Runas gastas em compras hoje (teto: 15.000 ᚱ) |
| `initial_runas` | REAL | Saldo inicial de Runas gravado no reset das 04:00 AM |

---

### `pv_users.db`
Registro por `(bot_id, user_key)` de usuários que já iniciaram contato no privado (PV) com o bot e controle do envio periódico (45 dias) do vCard da Ravena.

#### `pv_users`

| Coluna | Tipo | Descrição |
|---|---|---|
| `bot_id` | TEXT PK | Número de telefone canônico do bot (`bot.phoneNumber`); `bot.id` apenas quando o bot não tem número configurado. Linhas antigas chaveadas pelo id são migradas uma vez na inicialização |
| `user_key` | TEXT PK | Telefone canônico (variante mais longa, ex.: com o 9 adicional), JID `@lid` quando ainda sem PN, ou dígitos soltos ambíguos (backfill) |
| `user_lid` | TEXT | JID `@lid` associado ao usuário, quando conhecido |
| `user_pn` | TEXT | Telefone canônico associado ao usuário, quando conhecido (consultado junto com `user_key`/`user_lid`) |
| `has_pv` | INTEGER | Flag binária (`1` = usuário já enviou mensagem no PV deste bot) |
| `first_pv_at` | INTEGER | Timestamp (ms) da primeira interação em PV |
| `last_pv_at` | INTEGER | Timestamp (ms) da última interação em PV (gravado no máximo 1x/hora por usuário) |
| `last_vcard_sent_at` | INTEGER | Timestamp (ms) do último envio do vCard + lembrete de contato (cooldown de 45 dias) |
| `updated_at` | INTEGER | Timestamp (ms) da última atualização do registro |

#### `pv_meta`
Marcadores de manutenção executada uma única vez (`backfill_pv_users_v1`, `bot_key_phone_v1`).

| Coluna | Tipo | Descrição |
|---|---|---|
| `key` | TEXT PK | Nome do marcador |
| `value` | TEXT | JSON com o resultado (contagens por fonte do backfill, linhas migradas) |
| `updated_at` | INTEGER | Timestamp (ms) da execução |





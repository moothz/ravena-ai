# Contribuindo para o RavenaBot AI

Quer apoiar o projeto com uma doação? Veja **[DONATES.md](DONATES.md)**.

Este guia serve para pessoas e para agentes de IA. As regras completas do projeto estão em **[GEMINI.md](GEMINI.md)** (o mesmo arquivo que `AGENTS.md` e `CLAUDE.md`). Leia esse arquivo antes de abrir um PR.

## Ambiente

- Tudo roda em Docker (Node 20, canvas, sharp, ffmpeg). Não rode scripts nem testes direto no host.
- Configuração: copie `.env.example` para `.env` e preencha o que for usar.

## Testes

- `npm test`: testes de unidade (`src/testing/test_*.js`), sem rede e sem serviço externo.
- `npm run test:ci`: o mesmo, menos os listados em `src/testing/ci-excluded.txt`. É o que o CI roda.
- `RAVENA_INTEGRATION_TESTS=1 npm run test:integration`: testes em `src/testing/integration/`, que falam com serviço real.
- Os testes pulam a execução quando encontram `.env`, `bots.json` ou um `data/sqlites/core.db` de verdade, para não mexer em dados de produção.
- Para testar comandos sem WhatsApp, use o `FakeBot` e o `FakeMessage` de `src/testing/` (há um exemplo no `GEMINI.md`).
- Todo script de teste termina com `process.exit(0)` ou `process.exit(1)`.

## Antes do PR

- `npm run lint:fix`.
- Nada de telefone, JID, nome ou outro dado real de usuário em código, teste ou documentação. Use dados fictícios, como `5511999990001` e `120363000000000099@g.us`.
- Comando, rota ou serviço novo sai instrumentado com OpenTelemetry (veja [OBSERVABILITY.md](OBSERVABILITY.md)).
- Commits no padrão Conventional Commits, em português (`feat(escopo): ...`, `fix(escopo): ...`).
- PRs pequenos, um assunto por PR. Se a mudança mexe na economia do bot, o PR diz como registrar depois do deploy (seção "Mudanças de balanceamento" do `GEMINI.md`).

## Criar um comando

Para adicionar um novo comando fixo, crie um arquivo `.js` na pasta `src/functions/`.

Alguns comandos que outros usuários criaram:
- [Listas](src/functions/ListCommands.js)
- [Busca de Áudios no MyInstants](src/functions/MyInstantsAudioSearch.js)
- [Jogo: Anagrama](src/functions/AnagramGame.js)

Aqui vai uma boa base pra começar:

```javascript
const Logger = require('../utils/Logger');
const Command = require('../models/Command');
const ReturnMessage = require('../models/ReturnMessage');

const logger = new Logger('meus-comandos');

const commands = [
  new Command({
    name: 'exemplo',
    description: 'Um comando de exemplo',
    reactions: {
      before: "⌛️",  // Emoji mostrado antes da execução
      after: "✅"    // Emoji mostrado após a execução
    },
    method: async (bot, message, args, group) => {
      const chatId = message.group || message.author;
      logger.debug(`Executando comando exemplo`);
      
      // Obtém o primeiro argumento ou usa um valor padrão
      const nome = args.length > 0 ? args[0] : "mundo";
      
      // Envia a resposta
      return new ReturnMessage({
        chatId: chatId,
        content: `Olá, ${nome}!`
      });
    }
  })
];

// Exporta os comandos
module.exports = { commands };
```

### 🤖 Contribuindo: Criar comandos usando IA
Se você sabe pedir pras LLMs programarem, aqui vai uma dica de como fazer:

Anexe os seguintes arquivos:
```
- models/Group.js
- models/Command.js
- models/ReturnMessage.js
- Este código de exemplo acima como exemplo.js
```
Se estiver fazendo alguma função similar a alguma existente no bot, anexo também o arquivo JS da pasta functions - por exemplo, se for fazer um comando que retorne Stickers, anexe o `Stickers.js` para a IA saber como tratar ReturnMessage de stickers, etc.


Peça para o LLM:
```
Respeitando os padrões de implementação apresentados nos modelos e restante do projeto desenvolva um novo comando conforme instruções a seguir:
- Comando 'soletrar'
- Recebe como argumento várias palavras
- Para cada palavra recebida como argumento, separe as letras com hifen

Exemplo:
- Entrada: !soletrar batata porco
- Saída: B-A-T-A-T-A | P-O-R-C-O
```

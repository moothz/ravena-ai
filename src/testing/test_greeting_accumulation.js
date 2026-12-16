"use strict";

process.env.NODE_ENV = "test";
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const EventHandler = require("../EventHandler");

async function main() {
	const handler = new EventHandler();
	let savedGroup = null;
	handler.database = {
		saveGroup: async (g) => {
			savedGroup = g;
		},
		getGroup: async () => savedGroup
	};
	handler.variableProcessor = { process: async (text) => text };

	const group = {
		id: "group-test@g.us",
		name: "grupo",
		greetings: { text: "Entraram: {pessoa}|{pessoaEnter}|{pessoasVirgula}" },
		greetingAccumulation: { enabled: true, intervalMinutes: 30 }
	};
	savedGroup = group;

	const capturedMessages = [];
	const fakeBot = {
		id: "fake-bot",
		isConnected: true,
		sendMessage: async (chatId, text, options) => {
			capturedMessages.push({ chatId, text, options });
		}
	};

	const firstUser = { id: "5511111111111@s.whatsapp.net" };
	const secondUser = { id: "5522222222222@s.whatsapp.net" };

	// 1. Quando acúmulo está ativo, o primeiro usuário NÃO deve disparar envio imediato (retorna null)
	const firstResult = await handler.getAccumulatedGreetingUsers(
		fakeBot,
		group,
		"welcome",
		firstUser
	);
	assert.strictEqual(firstResult, null, "Primeiro usuário deve ser acumulado e retornar null");
	assert.strictEqual(group.greetingAccumulationState.welcome.length, 1);

	// 2. Segundo usuário também é acumulado
	const secondResult = await handler.getAccumulatedGreetingUsers(
		fakeBot,
		group,
		"welcome",
		secondUser
	);
	assert.strictEqual(secondResult, null, "Segundo usuário deve ser acumulado e retornar null");
	assert.strictEqual(group.greetingAccumulationState.welcome.length, 2);

	// 3. Ao disparar o flush, as mensagens agregadas são enviadas
	await handler.flushAccumulatedGreetings(fakeBot, group.id, "welcome", { name: "Grupo" });
	assert.strictEqual(capturedMessages.length, 1, "Deve enviar exatamente uma mensagem agregada");
	assert.match(capturedMessages[0].text, /@5511111111111 @5522222222222/);
	assert.match(capturedMessages[0].text, /- @5511111111111\n- @5522222222222/);
	assert.match(capturedMessages[0].text, /@5511111111111, @5522222222222/);
	assert.strictEqual(
		group.greetingAccumulationState.welcome.length,
		0,
		"Fila deve ser limpa após flush"
	);
	assert.ok(
		group.greetingAccumulationState.welcomeLastSentAt > 0,
		"LastSentAt deve ser atualizado"
	);

	// 4. Quando acúmulo está desativado, retorna imediatamente
	const disabledGroup = {
		id: "group-disabled@g.us",
		name: "grupo2",
		greetingAccumulation: { enabled: false }
	};
	const immediateResult = await handler.getAccumulatedGreetingUsers(
		fakeBot,
		disabledGroup,
		"welcome",
		firstUser
	);
	assert.deepStrictEqual(
		immediateResult,
		[firstUser],
		"Com acúmulo desligado, deve retornar usuário imediatamente"
	);

	// Limpa quaisquer timers pendentes
	if (handler.greetingTimers) {
		for (const timer of handler.greetingTimers.values()) {
			clearTimeout(timer);
		}
		handler.greetingTimers.clear();
	}

	// 5. Round-trip de persistência: fromRow → Group → toJSON preserva toggle e fila
	const Group = require("../models/Group");
	const GroupMapper = require("../utils/db/mappers/GroupMapper");

	const row = {
		id: "group-persist@g.us",
		name: "grupo-persist",
		greetings: {},
		farewells: {},
		json_data: JSON.stringify({
			greetingAccumulation: { enabled: true, intervalMinutes: 30 },
			greetingAccumulationState: {
				welcome: [{ id: "5511111111111@s.whatsapp.net" }],
				welcomeScheduledFor: Date.now() + 60000
			}
		})
	};

	const mapped = GroupMapper.fromRow(row);
	assert.strictEqual(
		mapped.greetingAccumulation.enabled,
		true,
		"fromRow deve preservar o toggle de acúmulo"
	);
	assert.strictEqual(mapped.greetingAccumulation.intervalMinutes, 30);
	assert.strictEqual(
		mapped.greetingAccumulationState.welcome.length,
		1,
		"fromRow deve preservar a fila de acumulação"
	);

	const groupInstance = new Group(mapped);
	assert.strictEqual(
		groupInstance.greetingAccumulation.enabled,
		true,
		"Group deve preservar o toggle de acúmulo"
	);
	assert.strictEqual(
		groupInstance.greetingAccumulationState.welcome.length,
		1,
		"Group deve preservar a fila de acumulação"
	);

	const serialized = JSON.parse(JSON.stringify(groupInstance));
	assert.strictEqual(
		serialized.greetingAccumulation.enabled,
		true,
		"toJSON deve preservar o toggle de acúmulo"
	);
	assert.strictEqual(
		serialized.greetingAccumulationState.welcome.length,
		1,
		"toJSON deve preservar a fila de acumulação"
	);

	// 6. Loop de perda de dados: um save posterior de OUTRO campo não pode
	//    regavar o default do toggle no json_data
	const cached = new Group(mapped); // instância do cache, como em Database.getGroup
	cached.greetings = { text: "novo texto" }; // painel salva somente outro campo
	const reSerialized = JSON.parse(JSON.stringify(cached)); // o que saveGroup grava em json_data
	const reRead = GroupMapper.fromRow({
		id: cached.id,
		json_data: JSON.stringify(reSerialized)
	});
	assert.strictEqual(
		reRead.greetingAccumulation.enabled,
		true,
		"Toggle ativo deve sobreviver a saves de outros campos"
	);
	assert.strictEqual(
		reRead.greetingAccumulationState.welcome.length,
		1,
		"Fila deve sobreviver a saves de outros campos"
	);

	// 7. Sem o campo no json_data (ou json_data nulo/malformado), fromRow devolve o default explícito
	const emptyRow = GroupMapper.fromRow({ id: "group-empty@g.us", json_data: "{}" });
	assert.deepStrictEqual(
		emptyRow.greetingAccumulation,
		{ enabled: false, intervalMinutes: 30 },
		"Default explícito quando o campo não existe"
	);
	assert.deepStrictEqual(emptyRow.greetingAccumulationState, {});

	const nullJsonRow = GroupMapper.fromRow({ id: "group-null@g.us", json_data: "null" });
	assert.deepStrictEqual(
		nullJsonRow.greetingAccumulation,
		{ enabled: false, intervalMinutes: 30 },
		"Default explícito quando json_data é 'null'"
	);
	assert.deepStrictEqual(nullJsonRow.greetingAccumulationState, {});

	const invalidStateRow = GroupMapper.fromRow({
		id: "group-invalid@g.us",
		json_data: JSON.stringify({
			greetingAccumulation: { enabled: true, intervalMinutes: 0 },
			greetingAccumulationState: []
		})
	});
	assert.deepStrictEqual(invalidStateRow.greetingAccumulation, {
		enabled: true,
		intervalMinutes: 30
	});
	assert.deepStrictEqual(invalidStateRow.greetingAccumulationState, {});

	console.log(
		"EventHandler: acúmulo com timer, agrupamento, variáveis de lista e persistência passaram com sucesso!"
	);
	process.exit(0);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});

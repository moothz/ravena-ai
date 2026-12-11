process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const MemoryCache = require("../utils/MemoryCache");
const WhatsAppBotGo = require("../WhatsAppBotGo");
const {
	MAX_PROFILE_PICTURE_ATTEMPTS,
	MAX_MENTIONS_TO_RESOLVE,
	fetchFirstValidProfilePicture,
	resolveMentionName,
	replaceMentionIdsWithNames
} = require("../utils/ProfilePictureHelper");

function createStubWhatsAppBotGo(apiPostImpl) {
	const bot = Object.create(WhatsAppBotGo.prototype);
	bot.id = "bot-teste";
	bot.instanceName = "bot-teste";
	bot.phoneNumber = "5511999990000";
	bot.myLid = null;
	bot.logger = {
		info: () => {},
		warn: () => {},
		error: () => {},
		debug: () => {}
	};
	bot.userCache = new MemoryCache(300000, 5000);
	bot.groupCache = new MemoryCache(60000, 500);
	bot.userInfoCircuitOpenUntil = 0;
	bot.userInfoCircuitCooldownMs = 60000;
	bot.userInfoNegativeCacheTtlMs = 60000;
	bot.cacheManager = {
		getPushnameFromCache: async () => null,
		putPushnameInCache: () => {}
	};
	bot.apiClient = {
		post: apiPostImpl
	};
	bot.isParticipating = () => true;
	bot.getPnFromLid = () => null;
	bot.eventHandler = {
		onGroupJoin: () => {},
		onGroupLeave: () => {},
		onGroupPromote: () => {},
		onGroupDemote: () => {}
	};
	return bot;
}

async function testHiddenMentionsZeroCalls() {
	const fakeBot = new FakeBot({ id: "fake-rate-limit" });
	let contactCalls = 0;
	let batchCalls = 0;
	fakeBot.getContactDetails = async () => {
		contactCalls++;
		return { name: "Fulano" };
	};
	fakeBot.prefetchContactsDetails = async () => {
		batchCalls++;
		return 0;
	};
	fakeBot.getChatDetails = async () => ({ participants: [] });

	const hiddenMentions = Array.from(
		{ length: 50 },
		(_, i) => `551199999${String(1000 + i).slice(-4)}@s.whatsapp.net`
	);
	const msg = {
		origin: {
			mentionedIds: hiddenMentions
		}
	};

	const out = await replaceMentionIdsWithNames(
		"Aviso geral do grupo sem arrobas no texto!",
		msg,
		{ id: "120363000000000099@g.us" },
		fakeBot
	);

	assert.strictEqual(out, "Aviso geral do grupo sem arrobas no texto!");
	assert.strictEqual(contactCalls, 0, "Menções ocultas não devem disparar getContactDetails");
	assert.strictEqual(batchCalls, 0, "Menções ocultas não devem disparar prefetchContactsDetails");
	console.log("✓ 50 menções ocultas sem @ no texto -> 0 chamadas de rede");
}

async function testResolveMentionPrioritizesGroupParticipants() {
	const fakeBot = new FakeBot({ id: "fake-priority" });
	let contactCalls = 0;
	fakeBot.getContactDetails = async () => {
		contactCalls++;
		return { name: "Rede" };
	};
	fakeBot.getChatDetails = async () => ({
		participants: [{ id: "5511999990001@s.whatsapp.net", pushName: "MariaDoGrupo" }]
	});

	const name = await resolveMentionName(fakeBot, "5511999990001@s.whatsapp.net", {
		id: "120363000000000099@g.us"
	});

	assert.strictEqual(name, "MariaDoGrupo");
	assert.strictEqual(contactCalls, 0, "Participante no grupo não deve chamar getContactDetails");
	console.log("✓ resolveMentionName prioriza participantes do grupo antes de getContactDetails");
}

async function testVisibleMentionsBatchAndLimit() {
	const postCalls = [];
	const bot = createStubWhatsAppBotGo(async (url, body) => {
		postCalls.push({ url, body });
		const Users = {};
		for (const num of body.number) {
			const digits = num.split("@")[0];
			Users[num] = { VerifiedName: `Nome_${digits.slice(-4)}`, LID: null, PictureID: "" };
		}
		return { data: { Users } };
	});
	bot.getChatDetails = async () => ({ participants: [] });

	// 25 menções visíveis no texto -> deve limitar a MAX_MENTIONS_TO_RESOLVE e fazer 1 único POST /user/info
	const jids = Array.from(
		{ length: 25 },
		(_, i) => `551199999${String(2000 + i).slice(-4)}@s.whatsapp.net`
	);
	const text = jids.map((j) => `@${j.split("@")[0]}`).join(" ");
	const msg = { origin: { mentionedIds: jids } };

	const out = await replaceMentionIdsWithNames(text, msg, { id: "120363000000000099@g.us" }, bot);

	assert.strictEqual(
		postCalls.length,
		1,
		"Deve consolidar todas as menções visíveis em 1 único POST"
	);
	assert.strictEqual(postCalls[0].url, "/user/info");
	assert.strictEqual(postCalls[0].body.number.length, MAX_MENTIONS_TO_RESOLVE);
	assert.ok(out.includes("@Nome_2000"));
	console.log(`✓ Menções visíveis consolidadas em 1 lote e limitadas a ${MAX_MENTIONS_TO_RESOLVE}`);
}

async function testProfilePictureAttemptLimit() {
	let avatarCalls = 0;
	const fakeBot = new FakeBot({ id: "fake-avatar" });
	const stubPic = async () => {
		avatarCalls++;
		return null;
	};
	fakeBot.getProfilePictureUrl = stubPic;
	fakeBot.client.getProfilePictureUrl = stubPic;

	const mentions = Array.from(
		{ length: 20 },
		(_, i) => `551199999${String(3000 + i).slice(-4)}@s.whatsapp.net`
	);
	const media = await fetchFirstValidProfilePicture(fakeBot, mentions);
	assert.strictEqual(media, null);
	assert.strictEqual(avatarCalls, MAX_PROFILE_PICTURE_ATTEMPTS);
	console.log(
		`✓ fetchFirstValidProfilePicture limita tentativas a ${MAX_PROFILE_PICTURE_ATTEMPTS}`
	);
}

async function testNegativeCacheAndCircuitBreaker() {
	let postCount = 0;
	const bot = createStubWhatsAppBotGo(async () => {
		postCount++;
		const err = new Error(
			"failed to send usync query: info query returned status 429: rate-overlimit"
		);
		err.response = { status: 500, data: "status 429: rate-overlimit" };
		throw err;
	});
	// userCache padrão = 5min; negative cache = 60s
	bot.userCache = new MemoryCache(300000, 5000);
	bot.userInfoNegativeCacheTtlMs = 60000;
	bot.userInfoCircuitCooldownMs = 60000;

	const first = await bot.getContactDetails("5511999994001@s.whatsapp.net", "PrefetchA");
	assert.strictEqual(first.name, "PrefetchA");
	assert.strictEqual(postCount, 1);

	// Confere que o negative cache preservou TTL <= 60s (não foi sobrescrito pelo default 300s)
	const entry = bot.userCache.cache.get("5511999994001@s.whatsapp.net");
	assert.ok(entry, "Deve gravar entrada no negative cache");
	const remainingMs = entry.expiresAt - Date.now();
	assert.ok(
		remainingMs > 0 && remainingMs <= 61000,
		`Negative cache deveria ter TTL ~60s, mas tem ${remainingMs}ms`
	);

	// Disjuntor deve estar aberto: outros contatos NÃO devem disparar POST /user/info
	assert.strictEqual(bot._isUserInfoCircuitOpen(), true);
	const second = await bot.getContactDetails("5511999994002@s.whatsapp.net", "PrefetchB");
	assert.strictEqual(second.name, "PrefetchB");
	const third = await bot.getContactDetails("5511999994003@s.whatsapp.net");
	assert.strictEqual(third.name, "5511999994003");
	assert.strictEqual(postCount, 1, "Disjuntor aberto deve impedir novas chamadas a /user/info");
	console.log("✓ Negative cache (60s) preservado e disjuntor pós-429 bloqueia rajada");
}

async function testGroupParticipantsUpdateBatchAndSenderOutsideLoop() {
	const postCalls = [];
	const bot = createStubWhatsAppBotGo(async (url, body) => {
		postCalls.push({ url, body });
		const Users = {};
		for (const num of body.number) {
			const digits = num.split("@")[0];
			Users[num] = { VerifiedName: `User_${digits.slice(-4)}`, LID: null, PictureID: "" };
		}
		return { data: { Users } };
	});
	bot.getChatDetails = async () => ({
		name: "Grupo Teste",
		notInGroup: false,
		isCommunity: false,
		isAnnounce: false,
		participants: []
	});

	const joinEvents = [];
	bot.eventHandler.onGroupJoin = (_b, ev) => joinEvents.push(ev);

	const participants = Array.from(
		{ length: 10 },
		(_, i) => `551199999${String(5000 + i).slice(-4)}@s.whatsapp.net`
	);

	await bot._handleGroupParticipantsUpdate({
		JID: "120363000000000099@g.us",
		Join: participants,
		Sender: "5511999995999@s.whatsapp.net",
		SenderPN: "5511999995999@s.whatsapp.net"
	});

	assert.strictEqual(joinEvents.length, 10);
	assert.strictEqual(
		postCalls.length,
		1,
		"Entrada de 10 participantes + Sender deve gerar 1 único POST /user/info"
	);
	assert.strictEqual(postCalls[0].body.number.length, 11);
	assert.strictEqual(joinEvents[0].responsavel.name, "User_5999");
	assert.strictEqual(joinEvents[9].user.name, "User_5009");
	console.log("✓ _handleGroupParticipantsUpdate faz 1 único lote para 10 participantes + Sender");
}

async function main() {
	console.log("=== Testando mitigação de rajadas /user/info (issue #171) ===");
	await testHiddenMentionsZeroCalls();
	await testResolveMentionPrioritizesGroupParticipants();
	await testVisibleMentionsBatchAndLimit();
	await testProfilePictureAttemptLimit();
	await testNegativeCacheAndCircuitBreaker();
	await testGroupParticipantsUpdateBatchAndSenderOutsideLoop();
	console.log("=== Todos os testes da issue #171 passaram ===");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});

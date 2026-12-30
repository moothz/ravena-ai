process.env.DISABLE_ACTIVITY = "true";
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
const assert = require("node:assert/strict");
const Management = require("../commands/Management");

async function scenario(mode) {
	const group = { id: "test-group", prefix: "!" };
	const trigger = "registroteste";
	const template = "{API#GET#JSON#https://example.invalid/resultado\n[texto]}";
	const message = {
		author: "test-admin",
		origin: { body: "!g-addCmd " + trigger + " " + template, getQuotedMessage: async () => null }
	};
	const calls = [];
	const manager = Object.create(Management.prototype);
	manager.logger = { info() {}, warn() {}, error() {} };
	manager.database = {
		getCustomCommands: async () => [],
		saveCustomCommand: async (_groupId, cmd) => {
			calls.push("save");
			assert.equal(cmd.startsWith, trigger);
			assert.deepEqual(cmd.responses, [template]);
			if (mode === "throw") throw new Error("internal-fixture-only");
			if (mode === "unknown") return undefined;
			return mode === "success";
		},
		clearCache: () => calls.push("clear")
	};
	const bot = {
		eventHandler: {
			commandHandler: {
				loadCustomCommandsForGroup: async () => calls.push("reload")
			}
		}
	};
	const reply = await manager.addCustomCommand(bot, message, [trigger, template], group);
	assert.equal(reply.chatId, group.id);
	if (mode === "success") {
		assert.match(reply.content, /adicionado com sucesso/i);
		assert.deepEqual(calls, ["save", "clear", "reload"]);
	} else {
		assert.doesNotMatch(reply.content, /sucesso|internal-fixture-only/i);
		assert.match(reply.content, /não foi possível confirmar/i);
		assert.deepEqual(calls, ["save"]);
	}
	console.log("OK registro: " + mode);
}
(async () => {
	for (const mode of ["success", "false", "throw", "unknown"]) await scenario(mode);
})().then(
	() => process.exit(0),
	(error) => {
		console.error(error);
		process.exit(1);
	}
);

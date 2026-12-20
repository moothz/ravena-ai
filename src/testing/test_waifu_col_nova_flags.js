process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const WaifuCommands = require("../functions/WaifuCommands");

async function main() {
	const originalPost = WaifuCommands.api.post;
	const calls = [];
	WaifuCommands.api.post = async (url, body) => {
		calls.push({ url, body });
		return {
			data: {
				data: {
					id: "col_1",
					name: body.name,
					description: body.description || null,
					isPrivate: Boolean(body.isPrivate),
					isLocked: Boolean(body.isLocked)
				}
			}
		};
	};

	const message = { author: "5511999990079@s.whatsapp.net", group: "120363000000000079@g.us" };

	// Sem flags: POST sem isPrivate/isLocked (defaults do backend)
	let res = await WaifuCommands.criarColecao(null, message, ["Segredos"].join(" ").split(" "));
	assert.strictEqual(calls[0].body.isPrivate, undefined);
	assert.strictEqual(calls[0].body.isLocked, undefined);
	assert.ok(!res.content.includes("Privada") && !res.content.includes("Bloqueada"));

	// private + block + descrição: flags vão no POST único e não vazam p/ descrição
	res = await WaifuCommands.criarColecao(
		null,
		message,
		"Meu | Segredos pessoais | private | block".split(" ")
	);
	assert.strictEqual(calls[1].body.isPrivate, true);
	assert.strictEqual(calls[1].body.isLocked, true);
	assert.strictEqual(calls[1].body.description, "Segredos pessoais");
	assert.ok(res.content.includes("🔒 Privada"));
	assert.ok(res.content.includes("🚫 Bloqueada"));

	// Só block, case-insensitive
	res = await WaifuCommands.criarColecao(null, message, "SoBlock | BLOCK".split(" "));
	assert.strictEqual(calls[2].body.isLocked, true);
	assert.strictEqual(calls[2].body.isPrivate, undefined);
	assert.strictEqual(calls[2].body.description, undefined);

	WaifuCommands.api.post = originalPost;
	console.log("✔ criarColecao: flags private/block OK");
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});

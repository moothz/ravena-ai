#!/usr/bin/env node
/**
 * Retroativo de cosméticos de doação (backgrounds + bordas Waifuletes).
 *
 * DRY-RUN (padrão): simula e imprime o que cada doador receberia, sem tocar
 * em nada. --apply: concede de verdade via API privada do Waifuletes e avança
 * o tracker cosmeticsProcessedAmount de cada doador.
 *
 * Sorteios determinísticos por doador (seed = nome do doador): o dry-run
 * mostra exatamente o que o --apply vai conceder.
 *
 * Regras (idênticas ao handler ao vivo — DonationCosmeticsService):
 *   - Backgrounds: 1 item por marco atingido no total (30/50/80/120/150/200/250/300),
 *     limite de 1 por pessoa (maxOwned=1 no catálogo).
 *   - Bordas: 1 por R$ 5 doados no total, sorteada pela faixa do total no
 *     momento em que o bloco foi atingido (replay do histórico); sem histórico,
 *     pela faixa do total atual.
 *
 * Doador sem número cadastrado: pulado e reportado (cosméticos ficam pendentes
 * até vincular o número). Doador sem conta no Waifuletes: pulado, reportado e
 * reprocessado na próxima doação/rodada (não cria conta automaticamente).
 *
 * Uso (dentro do container ravena-ai, ou no host com node_modules):
 *   node scripts/distribute-retroactive-donation-cosmetics.js
 *   node scripts/distribute-retroactive-donation-cosmetics.js --apply
 */

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const Database = require("../src/utils/Database");
const DonationCosmeticsService = require("../src/services/DonationCosmeticsService");

const APPLY = process.argv.includes("--apply");
const BR = "═".repeat(72);

function cumulativeEvents(historico) {
	return (Array.isArray(historico) ? historico : [])
		.slice()
		.sort((a, b) => (a.ts || 0) - (b.ts || 0))
		.reduce((acc, h) => {
			const prevCum = acc.length ? acc[acc.length - 1] : 0;
			acc.push(prevCum + (Number(h.valor) || 0));
			return acc;
		}, []);
}

function summarizePlan(plan) {
	const lines = [];
	if (plan.backgrounds.length > 0) {
		lines.push(
			`    🖼️  Backgrounds (${plan.backgrounds.length}): ${plan.backgrounds
				.map((b) => `${b.name} (R$ ${b.min})`)
				.join(", ")}`
		);
	}
	if (plan.borders.length > 0) {
		const agg = new Map();
		for (const b of plan.borders) {
			const key = `${b.tier}::${b.name}`;
			agg.set(key, (agg.get(key) || 0) + 1);
		}
		const detail = [...agg.entries()]
			.sort((a, b) => Number(b[0].split("::")[0]) - Number(a[0].split("::")[0]))
			.map(([key, count]) => {
				const [tier, name] = key.split("::");
				return `${count}x Nv. ${tier} ${name}`;
			})
			.join(", ");
		lines.push(`    🔲  Bordas (${plan.borders.length}): ${detail}`);
	}
	return lines.join("\n");
}

async function main() {
	const db = Database.getInstance();
	const donations = await db.getDonations();

	console.log(BR);
	console.log(
		APPLY
			? "RETROATIVO DE COSMÉTICOS DE DOAÇÃO — APLICANDO (waifuletes)"
			: "RETROATIVO DE COSMÉTICOS DE DOAÇÃO — DRY-RUN (nada será gravado)"
	);
	console.log(BR);

	let eligible = 0;
	let granted = 0;
	let failed = 0;
	let totalBackgrounds = 0;
	let totalBorders = 0;
	const noNumber = [];
	const noChanges = [];
	const failures = [];

	for (const donor of donations) {
		const total = Number(donor.valor) || 0;
		if (total <= 0) continue;

		const cleanNumber = donor.numero
			? String(donor.numero).replace(/\D/g, "")
			: "";
		if (!cleanNumber) {
			noNumber.push({ name: donor.nome, total });
			continue;
		}

		const prev =
			donor.cosmeticsProcessedAmount !== undefined &&
			donor.cosmeticsProcessedAmount !== null
				? Number(donor.cosmeticsProcessedAmount) || 0
				: 0;

		const plan = DonationCosmeticsService.planCosmetics(
			prev,
			total,
			cumulativeEvents(donor.historico),
			DonationCosmeticsService.makeSeededRng(donor.nome)
		);

		if (plan.backgrounds.length === 0 && plan.borders.length === 0) {
			noChanges.push({ name: donor.nome, total, prev });
			continue;
		}

		eligible++;
		totalBackgrounds += plan.backgrounds.length;
		totalBorders += plan.borders.length;

		console.log(
			`\n▶ ${donor.nome} — total R$ ${total.toFixed(2)} | já processado R$ ${prev.toFixed(2)} | número ${cleanNumber}`
		);
		console.log(summarizePlan(plan));

		if (!APPLY) continue;

		try {
			const result = await DonationCosmeticsService.grantDonationCosmetics({
				cleanNumber,
				donorName: donor.nome,
				plan,
				source: "donation_retroactive",
				totalAmount: total
			});
			if (result.success) {
				await db.updateDonorCosmeticsProcessed(donor.nome, total);
				granted++;
				console.log("    ✅ concedido + tracker avançado");
			} else if (result.userMissing) {
				failed++;
				failures.push({ name: donor.nome, reason: "sem conta no Waifuletes" });
				console.log("    ⚠️  sem conta no Waifuletes — será reprocessado na próxima rodada");
			} else {
				failed++;
				failures.push({
					name: donor.nome,
					reason: JSON.stringify(result.errors)
				});
				console.log(`    ❌ falha parcial: ${JSON.stringify(result.errors)}`);
			}
		} catch (err) {
			failed++;
			failures.push({ name: donor.nome, reason: err.message });
			console.log(`    ❌ erro: ${err.message}`);
		}
	}

	console.log(`\n${BR}`);
	console.log("RESUMO");
	console.log(BR);
	console.log(`Doadores elegíveis (cosméticos pendentes): ${eligible}`);
	if (APPLY) {
		console.log(`Concedidos com sucesso: ${granted}`);
		console.log(`Falhas/parciais: ${failed}`);
	} else {
		console.log(
			`Serão concedidos: ${totalBackgrounds} backgrounds + ${totalBorders} bordas`
		);
		console.log("Rode com --apply para conceder de verdade.");
	}
	if (noNumber.length > 0) {
		console.log(
			`\nSem número cadastrado (pendentes até vincular): ${noNumber
				.map((d) => `${d.name} (R$ ${d.total.toFixed(2)})`)
				.join(", ")}`
		);
	}
	if (noChanges.length > 0) {
		console.log(
			`\nSem cosméticos pendentes: ${noChanges.length} doador(es) já atualizados`
		);
	}
	if (failures.length > 0) {
		console.log(
			`\nFalhas: ${failures.map((f) => `${f.name}: ${f.reason}`).join(" | ")}`
		);
	}

	process.exit(0);
}

main().catch((err) => {
	console.error("Erro no retroativo de cosméticos:", err);
	process.exit(1);
});
const axios = require("axios");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const FishingGame = require("../functions/FishingGame");
const SlotsGame = require("../functions/SlotsGame");
const ShadowGardenBonusService = require("./ShadowGardenBonusService");
const ShadowGardenClient = require("./ShadowGardenClient");
const DonationCosmeticsService = require("./DonationCosmeticsService");

const logger = new Logger("donor-bonus-service");
const database = Database.getInstance();
const jardimClient = new ShadowGardenClient();

const WAIFULETES_URL = (
	process.env.WAIFULETES_API_URL || "http://host.docker.internal:3030"
).replace(/\/+$/, "");
const WAIFULETES_KEY = process.env.WAIFULETES_API_KEY;

const SIMPLE_ITEMS = ["Anzol de Titânio", "Bolso de Pesca", "Pochete de Iscas"];
const MEDIUM_ITEMS = ["Calça de Pesca", "Caixa de Iscas"];
const HIGH_ITEMS = ["Mochilão", "Viveiro Portátil"];

// Teto total de rolls por doação: 9 (base) + até MAX_EXTRA_MAX_ROLLS extras = 207 rolls
const MAX_ROLLS_CAP = 207;
const MAX_EXTRA_MAX_ROLLS = MAX_ROLLS_CAP - 9; // 198

/**
 * Returns the number of extra rolls granted by donations, capped at MAX_EXTRA_MAX_ROLLS
 * (total ceiling: 9 base + 198 extras = 207 rolls).
 * @param {number} totalAmount - Donation amount in R$
 * @returns {number}
 */
function extraMaxRollsFromTotal(totalAmount) {
	return Math.min(Math.floor(Math.max(0, Number(totalAmount) || 0) / 10), MAX_EXTRA_MAX_ROLLS);
}

/**
 * Cria buff de pesca correspondente a um upgrade
 * @param {string} itemName
 * @returns {Object}
 */
function createBuffForItem(itemName) {
	const upgrade = FishingGame.UPGRADES.find((u) => u.name === itemName);
	if (!upgrade) {
		throw new Error(`Item de pesca não encontrado: ${itemName}`);
	}
	const isPermanent = upgrade.effect === "inventory_slot" || upgrade.effect === "max_baits";
	return {
		type: upgrade.effect,
		value: upgrade.value || 0,
		minValue: upgrade.minValue || 0,
		maxValue: upgrade.maxValue || 0,
		remainingUses: isPermanent ? 999999 : upgrade.duration || 1,
		originalName: upgrade.name
	};
}

/**
 * Sorteia um elemento de um array
 * @param {Array} arr
 * @returns {*}
 */
function pickRandom(arr) {
	return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Retorna a quantidade de rolls concedidos por cada bloco de R$ 10 doados.
 * Regra: 50% dos rolls máximos do usuário (arredondado para cima), com mínimo garantido de 15 rolls.
 * @param {number} maxRolls - Teto máximo de rolls do usuário (base 9 + bônus de doação)
 * @returns {number}
 */
function getRollsPer10Block(maxRolls = 9) {
	const half = Math.ceil((Number(maxRolls) || 9) * 0.5);
	return Math.max(15, half);
}

/**
 * Calcula todos os bônus com base no valor acumulado de doações
 * @param {number} totalAmount - Valor total doado em R$
 * @returns {Object}
 */
function calculateBonuses(totalAmount) {
	totalAmount = Math.max(0, Number(totalAmount) || 0);

	const baits = Math.round(totalAmount * 2);
	const coins = Math.round(totalAmount * 3);
	const simpleItemsCount = Math.floor(totalAmount / 5);
	const mediumItemsCount = totalAmount >= 20 ? 1 : 0;
	const highItems30to50Count = totalAmount >= 30 ? 1 : 0;
	// Faixa acima de 50: 1 base em R$50 + 1 a cada R$10 acima de 50
	const highItemsAbove50Count = totalAmount >= 50 ? 1 + Math.floor((totalAmount - 50) / 10) : 0;
	const totalHighItems = highItems30to50Count + highItemsAbove50Count;
	const netEfficiencyBonus = totalAmount > 20 ? 1 + Math.floor((totalAmount - 21) / 5) : 0;

	// Waifus:
	// RARE: +2.0% por R$1 -> 1 + total * 0.02 (aos R$100: 3.0x ou +200%, teto 10.0)
	// EPIC: +3.5% por R$1 -> 1 + total * 0.035 (aos R$100: 4.5x ou +350%, teto 10.0)
	// LEGENDARY: +2.0% por R$1 -> 1 + total * 0.02 (aos R$100: 3.0x ou +200%, teto 10.0)
	const rarityMultipliers = {
		RARE: Math.min(10.0, Number((1 + totalAmount * 0.02).toFixed(3))),
		EPIC: Math.min(10.0, Number((1 + totalAmount * 0.035).toFixed(3))),
		LEGENDARY: Math.min(10.0, Number((1 + totalAmount * 0.02).toFixed(3)))
	};

	let wishlistMultiplier = null;
	if (totalAmount >= 50) {
		// Base de 4.0x (+300%) + 8% por real acima de 50 -> aos R$100: 8.0x (+700%) -> teto de 20.0x
		wishlistMultiplier = Math.min(20.0, Number((4.0 + (totalAmount - 50) * 0.08).toFixed(3)));
	}

	const runas = Math.round(totalAmount * 50); // 50 Runas por R$ 1 doado (moeda global RavenaBank)
	const mythicSlots = Math.floor(totalAmount / 50); // 1 Slot Mítico a cada R$ 50 doados
	const extraMaxRolls = extraMaxRollsFromTotal(totalAmount);
	const currentMaxRolls = 9 + extraMaxRolls;
	const rollsPer10 = getRollsPer10Block(currentMaxRolls);
	const bonusRolls = extraMaxRolls * rollsPer10;
	const renewClaimCooldowns = totalAmount >= 20;
	const dailyMarryBlocks = Math.floor(totalAmount / 30);

	// Pinto Game (+1% de tamanho por R$1)
	const pintoBonusPercent = Math.round(totalAmount * 1);
	const pintoMultiplier = Number((1 + totalAmount * 0.01).toFixed(3));

	const farm = ShadowGardenBonusService.calculateFarmDonationBonuses(totalAmount, 0).current;

	return {
		totalAmount,
		pesca: {
			baits,
			simpleItemsCount,
			mediumItemsCount,
			highItems30to50Count,
			highItemsAbove50Count,
			totalHighItems,
			netEfficiencyBonus
		},
		slots: {
			coins
		},
		bank: {
			runas
		},
		runas,
		waifu: {
			donorBadge: "VIP Doador 💎",
			rarityMultipliers,
			wishlistMultiplier,
			extraMaxRolls,
			bonusRolls,
			runas,
			mythicSlots,
			renewClaimCooldowns,
			dailyMarryBlocks
		},
		mythicSlots,
		bonusRolls,
		renewClaimCooldowns,
		dailyMarryBlocks,
		pinto: {
			bonusPercent: pintoBonusPercent,
			multiplier: pintoMultiplier
		},
		fazenda: farm
	};
}

/**
 * Calcula o delta incremental entre o total atual e o já processado
 * @param {number} totalAmount
 * @param {number} previousAmount
 * @returns {Object}
 */
function calculateIncrementalBonuses(totalAmount, previousAmount = 0) {
	totalAmount = Math.max(0, Number(totalAmount) || 0);
	previousAmount = Math.max(0, Number(previousAmount) || 0);

	const current = calculateBonuses(totalAmount);
	const previous = calculateBonuses(previousAmount);

	const deltaAmount = Math.max(0, totalAmount - previousAmount);
	const deltaBaits = Math.max(0, current.pesca.baits - previous.pesca.baits);
	const deltaCoins = Math.max(0, current.slots.coins - previous.slots.coins);
	const deltaRunas = Math.max(
		0,
		(current.bank?.runas || current.runas || 0) - (previous.bank?.runas || previous.runas || 0)
	);
	const deltaSimpleItems = Math.max(
		0,
		current.pesca.simpleItemsCount - previous.pesca.simpleItemsCount
	);
	const deltaMediumItems = Math.max(
		0,
		current.pesca.mediumItemsCount - previous.pesca.mediumItemsCount
	);
	const deltaHighItems = Math.max(0, current.pesca.totalHighItems - previous.pesca.totalHighItems);
	const deltaMythicSlots = Math.max(
		0,
		(current.waifu.mythicSlots || 0) - (previous.waifu.mythicSlots || 0)
	);
	// [RESET] Recarga de rolls por doação independente do teto de maxRolls: os blocos de
	// R$ 10 contam sem truncar em MAX_EXTRA_MAX_ROLLS; o teto de 207 continua valendo só
	// para o maxRolls do usuário. Remover este desvio no reset da season (voltar a
	// truncar os blocos com extraMaxRollsFromTotal).
	const deltaRollsBlocks = Math.max(
		0,
		Math.floor(totalAmount / 10) - Math.floor(previousAmount / 10)
	);
	const donorMaxRolls = 9 + extraMaxRollsFromTotal(previousAmount);
	const deltaBonusRolls = deltaRollsBlocks * getRollsPer10Block(donorMaxRolls);

	const renewClaimCooldowns = deltaAmount >= 20;
	const deltaDailyMarryBlocks = Math.max(
		0,
		Math.floor(totalAmount / 30) - Math.floor(previousAmount / 30)
	);

	const farmDelta = ShadowGardenBonusService.calculateFarmDonationBonuses(
		totalAmount,
		previousAmount
	).delta;

	return {
		deltaAmount,
		deltaBaits,
		deltaCoins,
		deltaRunas,
		deltaSimpleItems,
		deltaMediumItems,
		deltaHighItems,
		deltaFazenda: farmDelta,
		deltaMythicSlots,
		deltaBonusRolls,
		renewClaimCooldowns,
		deltaDailyMarryBlocks,
		current,
		previous
	};
}

/**
 * Busca doador pelo número de telefone
 * @param {string} number
 * @returns {Promise<Object|null>}
 */
async function getDonorByNumber(number) {
	if (!number) return null;
	const clean = String(number).replace(/\D/g, "");
	if (!clean) return null;
	let donor = await database.getDonorByNumber(clean);
	if (!donor) {
		try {
			const AccountLinkService = require("./AccountLinkService");
			const linkedWaId =
				AccountLinkService.getInstance().getLinkedWhatsApp("telegram", clean) ||
				AccountLinkService.getInstance().getLinkedWhatsApp("discord", clean);
			if (linkedWaId) {
				donor = await database.getDonorByNumber(linkedWaId);
			}
		} catch (_) {}
	}
	return donor;
}

/**
 * Busca doador pelo userId do WhatsApp
 * @param {string} userId
 * @returns {Promise<Object|null>}
 */
async function getDonorByUserId(userId) {
	return getDonorByNumber(userId);
}

/**
 * Retorna o valor total doado pelo userId
 * @param {string} userId
 * @returns {Promise<number>}
 */
async function getDonorTotal(userId) {
	const donor = await getDonorByUserId(userId);
	return donor ? Number(donor.valor) || 0 : 0;
}

/**
 * Credita slots de personagens míticos para o usuário na API do Waifuletes
 * @param {string} cleanNumber
 * @param {number} amount
 * @param {number} totalAmount
 * @param {string} [reason="DONATE_R$50"]
 * @returns {Promise<Object|null>}
 */
async function creditMythicSlots(cleanNumber, amount, totalAmount, reason = "DONATE_R$50") {
	if (!amount || amount <= 0 || !cleanNumber) return null;
	const userId = cleanNumber.includes("@") ? cleanNumber.split("@")[0].split(":")[0] : cleanNumber;
	const url = `${WAIFULETES_URL}/user/${encodeURIComponent(userId)}/mythic-slots`;
	const headers = {
		Authorization: `Bearer ${WAIFULETES_KEY || ""}`,
		"Content-Type": "application/json"
	};
	const payload = {
		amount,
		reason,
		donateValue: totalAmount
	};
	return await axios.post(url, payload, { headers, timeout: 10000 });
}

/**
 * Credita rolls extras de sorteio para o usuário na API do Waifuletes
 * @param {string} cleanNumber
 * @param {number} amount
 * @param {number} totalAmount
 * @param {string} [reason="DONATE_R$10"]
 * @returns {Promise<Object|null>}
 */
async function creditWaifuRolls(cleanNumber, amount, totalAmount, reason = "DONATE_R$10") {
	if (!amount || amount <= 0 || !cleanNumber) return null;
	const userId = cleanNumber.includes("@") ? cleanNumber.split("@")[0].split(":")[0] : cleanNumber;
	const url = `${WAIFULETES_URL}/user/${encodeURIComponent(userId)}/rolls/add`;
	const headers = {
		Authorization: `Bearer ${WAIFULETES_KEY || ""}`,
		"Content-Type": "application/json"
	};
	const payload = {
		amount,
		reason,
		donateValue: totalAmount,
		// Persiste o teto de maxRolls no Waifuletes (rolls:max:<userId>) para que o
		// usuário mantenha o teto mesmo em chamadas que não passem extraMaxRolls.
		extraMaxRolls: extraMaxRollsFromTotal(totalAmount)
	};
	return await axios.post(url, payload, { headers, timeout: 10000 });
}

/**
 * Renova todos os cooldowns de casamento do usuário na API do Waifuletes (para doações >= R$ 20)
 * @param {string} cleanNumber
 * @param {number} totalAmount
 * @param {string} [reason="DONATE_R$20"]
 * @returns {Promise<Object|null>}
 */
async function resetWaifuClaimCooldowns(cleanNumber, totalAmount, reason = "DONATE_R$20") {
	if (!cleanNumber) return null;
	const userId = cleanNumber.includes("@") ? cleanNumber.split("@")[0].split(":")[0] : cleanNumber;
	const url = `${WAIFULETES_URL}/user/${encodeURIComponent(userId)}/reset-claim-cooldowns`;
	const headers = {
		Authorization: `Bearer ${WAIFULETES_KEY || ""}`,
		"Content-Type": "application/json"
	};
	const payload = {
		reason,
		donateValue: totalAmount
	};
	return await axios.post(url, payload, { headers, timeout: 10000 });
}

/**
 * Remove do consumo do limite diário de casamento no Waifuletes (a cada R$ 30 doados: -1 lendário, -1 épico, -5 raros, -10 incomuns, -15 comuns)
 * @param {string} cleanNumber
 * @param {number} blocks
 * @param {number} totalAmount
 * @param {string} [reason="DONATE_R$30"]
 * @returns {Promise<Object|null>}
 */
async function reduceWaifuDailyMarryLimits(
	cleanNumber,
	blocks,
	totalAmount,
	reason = "DONATE_R$30"
) {
	if (!blocks || blocks <= 0 || !cleanNumber) return null;
	const userId = cleanNumber.includes("@") ? cleanNumber.split("@")[0].split(":")[0] : cleanNumber;
	const url = `${WAIFULETES_URL}/user/${encodeURIComponent(userId)}/daily-marry/reduce`;
	const headers = {
		Authorization: `Bearer ${WAIFULETES_KEY || ""}`,
		"Content-Type": "application/json"
	};
	const payload = {
		blocks,
		reason,
		donateValue: totalAmount
	};
	return await axios.post(url, payload, { headers, timeout: 10000 });
}

/**
 * Retorna os bônus para a API de Waifus (POST /roll)
 * @param {string} userId
 * @returns {Promise<Object|null>}
 */
async function getWaifuRollBonuses(userId) {
	const donor = await getDonorByUserId(userId);
	if (!donor || !donor.valor || donor.valor <= 0) {
		return null;
	}
	const bonuses = calculateBonuses(donor.valor);
	const result = {
		donorBadge: bonuses.waifu.donorBadge,
		rarityMultipliers: bonuses.waifu.rarityMultipliers,
		extraMaxRolls: bonuses.waifu.extraMaxRolls
	};
	if (bonuses.waifu.wishlistMultiplier) {
		result.wishlistMultiplier = bonuses.waifu.wishlistMultiplier;
	}
	return result;
}

/**
 * Concede bônus de doação (iscas, moedas e itens sorteados)
 * @param {string|Object} donorIdentifier - Nome, número ou objeto doador
 * @param {number} totalAmount - Valor acumulado total
 * @param {number} [previousAmount=0] - Valor já processado anteriormente
 * @param {Object} [options={}] - { dryRun: boolean }
 * @returns {Promise<Object>}
 */
async function awardDonorBonuses(
	donorIdentifier,
	totalAmount,
	previousAmount = undefined,
	options = {}
) {
	try {
		let donor;
		if (donorIdentifier && typeof donorIdentifier === "object") {
			donor = donorIdentifier;
		} else if (typeof donorIdentifier === "string") {
			donor =
				(await database.getDonorByName(donorIdentifier)) ||
				(await database.getDonorByNumber(donorIdentifier));
		}

		if (!donor) {
			return { success: false, reason: "Doador não encontrado" };
		}

		if (!donor.numero) {
			return { success: false, reason: "Doador sem número de WhatsApp cadastrado" };
		}

		const cleanNumber = String(donor.numero).replace(/\D/g, "");
		if (!cleanNumber) {
			return { success: false, reason: "Número de telefone inválido" };
		}

		if (previousAmount === undefined || previousAmount === null) {
			previousAmount = Number(donor.bonusesProcessedAmount) || 0;
		}

		const previousRunasAmount =
			donor.runasProcessedAmount !== undefined && donor.runasProcessedAmount !== null
				? Number(donor.runasProcessedAmount) || 0
				: donor.zinthosProcessedAmount !== undefined && donor.zinthosProcessedAmount !== null
					? Number(donor.zinthosProcessedAmount) || 0
					: previousAmount || 0;

		const previousRollsAmount =
			donor.rollsProcessedAmount !== undefined && donor.rollsProcessedAmount !== null
				? Number(donor.rollsProcessedAmount) || 0
				: previousAmount || 0;

		const previousDailyMarryAmount =
			donor.dailyMarryProcessedAmount !== undefined && donor.dailyMarryProcessedAmount !== null
				? Number(donor.dailyMarryProcessedAmount) || 0
				: previousAmount || 0;

		const delta = calculateIncrementalBonuses(totalAmount, previousAmount);
		const deltaRunas = Math.max(
			0,
			Math.round(totalAmount * 50) - Math.round(previousRunasAmount * 50)
		);
		delta.deltaRunas = deltaRunas;

		// [RESET] Mesma regra de calculateIncrementalBonuses: blocos de R$ 10 sem truncar
		// pelo teto; o teto de 207 vale só para o maxRolls. Remover no reset da season.
		const deltaRollsBlocks = Math.max(
			0,
			Math.floor(totalAmount / 10) - Math.floor(previousRollsAmount / 10)
		);
		const baseMaxRolls = 9 + extraMaxRollsFromTotal(previousRollsAmount);
		const deltaBonusRolls = deltaRollsBlocks * getRollsPer10Block(baseMaxRolls);
		delta.deltaBonusRolls = deltaBonusRolls;

		const deltaDailyMarryBlocks = Math.max(
			0,
			Math.floor(totalAmount / 30) - Math.floor(previousDailyMarryAmount / 30)
		);
		delta.deltaDailyMarryBlocks = deltaDailyMarryBlocks;
		delta.renewClaimCooldowns = delta.deltaAmount >= 20;

		// Cosméticos de doação no Waifuletes (backgrounds por marco + 1 borda por
		// R$ 5). O replay do histórico sorteia cada bloco pela faixa do total no
		// momento em que foi atingido; sem histórico, tudo pela faixa do total atual.
		const previousCosmeticsAmount =
			donor.cosmeticsProcessedAmount !== undefined && donor.cosmeticsProcessedAmount !== null
				? Number(donor.cosmeticsProcessedAmount) || 0
				: 0;
		const cosmeticsEvents = Array.isArray(donor.historico)
			? donor.historico
					.slice()
					.sort((a, b) => (a.ts || 0) - (b.ts || 0))
					.reduce((acc, h) => {
						const prevCum = acc.length ? acc[acc.length - 1] : 0;
						acc.push(prevCum + (Number(h.valor) || 0));
						return acc;
					}, [])
			: [];
		const cosmeticsPlan = DonationCosmeticsService.planCosmetics(
			previousCosmeticsAmount,
			totalAmount,
			cosmeticsEvents
		);
		const hasCosmetics =
			cosmeticsPlan.backgrounds.length > 0 || cosmeticsPlan.borders.length > 0;
		const cosmeticsSummary = hasCosmetics
			? DonationCosmeticsService.formatCosmeticsSummary(cosmeticsPlan)
			: "";

		if (
			delta.deltaAmount <= 0 &&
			deltaRunas <= 0 &&
			(delta.deltaMythicSlots || 0) <= 0 &&
			deltaBonusRolls <= 0 &&
			!delta.renewClaimCooldowns &&
			deltaDailyMarryBlocks <= 0 &&
			!hasCosmetics
		) {
			return {
				success: true,
				dryRun: !!options.dryRun,
				cleanNumber,
				donorName: donor.nome,
				noChanges: true,
				delta,
				message: "Nenhum bônus pendente para conceder"
			};
		}

		// Sorteia os itens físicos de pesca
		const chosenItems = [];
		for (let i = 0; i < delta.deltaSimpleItems; i++) {
			chosenItems.push({ tier: "simples", name: pickRandom(SIMPLE_ITEMS) });
		}
		for (let i = 0; i < delta.deltaMediumItems; i++) {
			chosenItems.push({ tier: "medio", name: pickRandom(MEDIUM_ITEMS) });
		}
		for (let i = 0; i < delta.deltaHighItems; i++) {
			chosenItems.push({ tier: "alto", name: pickRandom(HIGH_ITEMS) });
		}

		const dryRun = Boolean(options.dryRun);

		if (!dryRun) {
			// 1. Concede Iscas
			if (delta.deltaBaits > 0) {
				await FishingGame.addBaits(cleanNumber, delta.deltaBaits);
			}

			// 2. Concede Moedas nos Slots (bypassa MAX_COINS)
			if (delta.deltaCoins > 0) {
				await SlotsGame.addCoins(cleanNumber, delta.deltaCoins, true);
			}

			// 3. Concede Itens de Pesca
			for (const item of chosenItems) {
				const buff = createBuffForItem(item.name);
				await FishingGame.addBuff(cleanNumber, buff, false);
			}

			// 4. Concede Itens e Decorações da Fazenda (Jardim das Sombras)
			if (delta.deltaFazenda) {
				try {
					if (delta.deltaFazenda.dailyLuck > 0) {
						await jardimClient.adminGive(cleanNumber, {
							itemId: "liquid_ashes",
							amount: delta.deltaFazenda.dailyLuck,
							reason: "donor_reward"
						});
					}
					if (delta.deltaFazenda.coinsBonus > 0) {
						await jardimClient.adminGive(cleanNumber, {
							itemId: "midas_tear",
							amount: delta.deltaFazenda.coinsBonus,
							reason: "donor_reward"
						});
					}
					if (delta.deltaFazenda.growthSpeed > 0) {
						await jardimClient.adminGive(cleanNumber, {
							itemId: "spectral_sigh",
							amount: delta.deltaFazenda.growthSpeed,
							reason: "donor_reward"
						});
					}
					if (delta.deltaFazenda.decors && delta.deltaFazenda.decors.length > 0) {
						for (const decorId of delta.deltaFazenda.decors) {
							await jardimClient.adminGive(cleanNumber, {
								itemId: decorId,
								amount: 1,
								reason: "donor_reward"
							});
						}
					}
				} catch (farmErr) {
					logger.warn(
						`[DonorBonusService] Falha ao despachar itens da fazenda para ${cleanNumber}: ${farmErr.message}`
					);
				}
			}

			// 5. Concede Runas no RavenaBank
			if (deltaRunas > 0) {
				try {
					const BankService = require("./BankService");
					await BankService.creditRunas(cleanNumber, deltaRunas, {
						recordTransaction: true,
						source: "donor_bonus",
						details: { donorName: donor.nome, totalAmount }
					});
					await database.updateDonorRunasProcessed(donor.nome, totalAmount);
				} catch (bErr) {
					logger.warn(
						`[DonorBonusService] Falha ao creditar Runas para ${cleanNumber}: ${bErr.message}`
					);
				}
			}

			// 6. Concede Slots Míticos no Waifuletes
			if (delta.deltaMythicSlots > 0) {
				try {
					await creditMythicSlots(cleanNumber, delta.deltaMythicSlots, totalAmount, "DONATE_R$50");
				} catch (mErr) {
					logger.warn(
						`[DonorBonusService] Falha ao creditar ${delta.deltaMythicSlots} slot(s) mítico(s) para ${cleanNumber}: ${mErr.message}`
					);
				}
			}

			// 6.1. Concede Rolls no Waifuletes (a cada R$ 10 doados)
			if (deltaBonusRolls > 0) {
				try {
					await creditWaifuRolls(cleanNumber, deltaBonusRolls, totalAmount, "DONATE_R$10");
					await database.updateDonorRollsProcessed(donor.nome, totalAmount);
				} catch (rErr) {
					logger.warn(
						`[DonorBonusService] Falha ao creditar ${deltaBonusRolls} roll(s) para ${cleanNumber}: ${rErr.message}`
					);
				}
			}

			// 6.2. Renova cooldowns de casamento no Waifuletes (para doações >= R$ 20)
			if (delta.renewClaimCooldowns) {
				try {
					await resetWaifuClaimCooldowns(cleanNumber, totalAmount, "DONATE_R$20");
				} catch (cdErr) {
					logger.warn(
						`[DonorBonusService] Falha ao renovar cooldowns de casamento para ${cleanNumber}: ${cdErr.message}`
					);
				}
			}

			// 6.3. Reduz limites diários de casamento no Waifuletes (a cada R$ 30 doados)
			if (deltaDailyMarryBlocks > 0) {
				try {
					await reduceWaifuDailyMarryLimits(
						cleanNumber,
						deltaDailyMarryBlocks,
						totalAmount,
						"DONATE_R$30"
					);
					await database.updateDonorDailyMarryProcessed(donor.nome, totalAmount);
				} catch (dmErr) {
					logger.warn(
						`[DonorBonusService] Falha ao reduzir limites diários de casamento para ${cleanNumber}: ${dmErr.message}`
					);
				}
			}

			// 6.4. Concede cosméticos de doação no Waifuletes (backgrounds + bordas)
			if (hasCosmetics) {
				try {
					const cosmeticsResult = await DonationCosmeticsService.grantDonationCosmetics({
						cleanNumber,
						donorName: donor.nome,
						plan: cosmeticsPlan,
						source: "donation_reward",
						totalAmount
					});
					if (cosmeticsResult.success) {
						await database.updateDonorCosmeticsProcessed(donor.nome, totalAmount);
					} else {
						logger.warn(
							`[DonorBonusService] Cosméticos de doação concedidos parcialmente para ${donor.nome}: ${JSON.stringify(cosmeticsResult.errors)}`
						);
					}
				} catch (cErr) {
					logger.warn(
						`[DonorBonusService] Falha ao conceder cosméticos de doação para ${cleanNumber}: ${cErr.message}`
					);
				}
			}

			// 7. Atualiza o valor processado no banco de doações (pesca e slots)
			if (delta.deltaAmount > 0) {
				await database.updateDonorBonusProcessed(donor.nome, totalAmount);
			}

			let logDetails = `+${delta.deltaBaits} iscas, +${delta.deltaCoins} moedas, +${deltaRunas} Runas, +${chosenItems.length} itens`;
			if (delta.deltaMythicSlots > 0) {
				logDetails += `, +${delta.deltaMythicSlots} slots míticos`;
			}
			if (deltaBonusRolls > 0) {
				logDetails += `, +${deltaBonusRolls} rolls waifuletes`;
			}
			if (delta.renewClaimCooldowns) {
				logDetails += `, cooldowns casamento renovados`;
			}
			if (deltaDailyMarryBlocks > 0) {
				logDetails += `, +${deltaDailyMarryBlocks} blocos limite casamento diário`;
			}
			if (delta.deltaFazenda) {
				const fLog = [];
				if (delta.deltaFazenda.dailyLuck > 0) fLog.push(`+${delta.deltaFazenda.dailyLuck} cinzas`);
				if (delta.deltaFazenda.coinsBonus > 0) fLog.push(`+${delta.deltaFazenda.coinsBonus} midas`);
				if (delta.deltaFazenda.growthSpeed > 0)
					fLog.push(`+${delta.deltaFazenda.growthSpeed} suspiro`);
				if (delta.deltaFazenda.decors?.length > 0)
					fLog.push(`+${delta.deltaFazenda.decors.length} decors`);
				if (fLog.length > 0) logDetails += `, fazenda: [${fLog.join(", ")}]`;
			}
			if (hasCosmetics) {
				logDetails += `, +${cosmeticsPlan.backgrounds.length} backgrounds, +${cosmeticsPlan.borders.length} bordas waifuletes`;
			}

			logger.info(
				`[DonorBonusService] Bônus concedidos com sucesso para ${donor.nome} (${cleanNumber}): ${logDetails}.`
			);
		} else {
			let dryLog = `+${delta.deltaBaits} iscas, +${delta.deltaCoins} moedas, +${deltaRunas} Runas, +${chosenItems.length} itens.`;
			if (hasCosmetics) {
				dryLog += ` +${cosmeticsPlan.backgrounds.length} backgrounds, +${cosmeticsPlan.borders.length} bordas waifuletes.`;
			}
			logger.info(
				`[DonorBonusService] [DRY-RUN] Simulação de bônus para ${donor.nome} (${cleanNumber}): ${dryLog}`
			);
		}

		const bonusMsg = formatBonusMessage({
			success: true,
			delta,
			chosenItems,
			cosmeticsSummary
		});

		return {
			success: true,
			dryRun,
			cleanNumber,
			donorName: donor.nome,
			totalAmount,
			previousAmount,
			delta,
			chosenItems,
			cosmetics: hasCosmetics
				? {
						backgrounds: cosmeticsPlan.backgrounds,
						borders: cosmeticsPlan.borders
					}
				: null,
			cosmeticsSummary,
			bonusMsg
		};
	} catch (error) {
		logger.error("Erro ao conceder bônus de doador:", error);
		return { success: false, error: error.message };
	}
}

/**
 * Formata em texto legível a mensagem de bônus concedidos para doadores
 * @param {Object} bonusRes - Objeto de resultado retornado por awardDonorBonuses
 * @returns {string} Mensagem formatada iniciando com quebra de linha (se houver bônus)
 */
function formatBonusMessage(bonusRes) {
	if (
		!bonusRes ||
		!bonusRes.success ||
		!bonusRes.delta ||
		(bonusRes.delta.deltaAmount <= 0 &&
			(bonusRes.delta.deltaRunas || 0) <= 0 &&
			(bonusRes.delta.deltaMythicSlots || 0) <= 0 &&
			(bonusRes.delta.deltaBonusRolls || 0) <= 0 &&
			!bonusRes.delta.renewClaimCooldowns &&
			(bonusRes.delta.deltaDailyMarryBlocks || 0) <= 0 &&
			!bonusRes.cosmeticsSummary)
	) {
		return "";
	}

	const { delta, chosenItems } = bonusRes;
	const parts = [];

	if (delta.deltaBaits > 0) {
		parts.push(`+${delta.deltaBaits} iscas`);
	}
	if (delta.deltaCoins > 0) {
		parts.push(`+${delta.deltaCoins} moedas`);
	}
	if (delta.deltaRunas > 0) {
		parts.push(`+${delta.deltaRunas.toLocaleString("pt-BR")} Runas (ᚱ)`);
	}
	if (delta.deltaBonusRolls > 0) {
		parts.push(`+${delta.deltaBonusRolls} rolls no Waifuletes`);
	}
	const itemsCount = chosenItems?.length || 0;
	if (itemsCount > 0) {
		parts.push(`+${itemsCount} ${itemsCount === 1 ? "item de pesca" : "itens de pesca"}`);
	}

	let msg = "";
	if (parts.length > 0) {
		msg += `\n🎁 *Bônus concedidos:* ${parts.join(", ")}!`;
	}

	// Bônus da Fazenda (Jardim Lutoso)
	if (delta.deltaFazenda) {
		const farmParts = [];
		if (delta.deltaFazenda.dailyLuck > 0) {
			const count = delta.deltaFazenda.dailyLuck;
			farmParts.push(`+${count} Cinzas Líquidas`);
		}
		if (delta.deltaFazenda.coinsBonus > 0) {
			const count = delta.deltaFazenda.coinsBonus;
			farmParts.push(`+${count} ${count === 1 ? "Lágrima de Midas" : "Lágrimas de Midas"}`);
		}
		if (delta.deltaFazenda.growthSpeed > 0) {
			const count = delta.deltaFazenda.growthSpeed;
			farmParts.push(`+${count} ${count === 1 ? "Suspiro Espectral" : "Suspiros Espectrais"}`);
		}
		if (delta.deltaFazenda.decors && delta.deltaFazenda.decors.length > 0) {
			const count = delta.deltaFazenda.decors.length;
			const decorNames = delta.deltaFazenda.decors
				.map((d) => ShadowGardenBonusService.VIP_DECOR_NAMES?.[d] || d)
				.join(", ");
			if (count <= 2) {
				farmParts.push(
					`+${count} ${count === 1 ? "decoração VIP" : "decorações VIP"} (${decorNames})`
				);
			} else {
				farmParts.push(`+${count} decorações VIP`);
			}
		}

		if (farmParts.length > 0) {
			msg += `\n🦇 *Fazenda:* ${farmParts.join(", ")}!`;
		}
	}

	// Bônus de Slots Míticos (Waifuletes)
	if (delta.deltaMythicSlots > 0) {
		const count = delta.deltaMythicSlots;
		msg += `\n🔮 *Personagens Míticos:* +${count} ${count === 1 ? "slot liberado" : "slots liberados"} para forjar no painel web!`;
	}

	// Renovação de Cooldowns de Casamento (Waifuletes)
	if (delta.renewClaimCooldowns) {
		msg += `\n💍 *Casamentos:* Cooldowns de casamento renovados (todos disponíveis)!`;
	}

	// Redução do Limite Diário de Casamento (Waifuletes)
	if (delta.deltaDailyMarryBlocks > 0) {
		const b = delta.deltaDailyMarryBlocks;
		msg += `\n💍 *Limite Diário de Casamento:* -${b} lendário, -${b} épico, -${b * 5} raros, -${b * 10} incomuns, -${b * 15} comuns liberados no seu limite diário!`;
	}

	// Cosméticos de Doação (Waifuletes — backgrounds + bordas)
	if (bonusRes.cosmeticsSummary) {
		msg += `\n${bonusRes.cosmeticsSummary}`;
	}

	return msg;
}

module.exports = {
	SIMPLE_ITEMS,
	MEDIUM_ITEMS,
	HIGH_ITEMS,
	MAX_ROLLS_CAP,
	MAX_EXTRA_MAX_ROLLS,
	extraMaxRollsFromTotal,
	getRollsPer10Block,
	calculateBonuses,
	calculateIncrementalBonuses,
	getDonorByNumber,
	getDonorByUserId,
	getDonorTotal,
	getWaifuRollBonuses,
	awardDonorBonuses,
	creditMythicSlots,
	creditWaifuRolls,
	resetWaifuClaimCooldowns,
	reduceWaifuDailyMarryLimits,
	formatBonusMessage
};

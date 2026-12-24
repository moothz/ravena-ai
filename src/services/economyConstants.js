/**
 * economyConstants.js
 *
 * Parâmetros de balanceamento das Runas usados pelo BankService (câmbio, cotas diárias, loja). Módulo
 * puro (sem banco, rede nem cron): o BankService importa daqui e a carga do painel da economia
 * (EconomyAnalyticsService, no worker) lê daqui para registrar sozinha as mudanças (anotação 'auto'
 * na aba Mudanças) com o valor antigo e o novo.
 *
 * Valor novo de economia das Runas entra aqui. O teste de guarda (test_economy_analytics.js) falha se
 * o BankService ganhar uma constante de módulo que não venha deste arquivo nem esteja na lista de
 * ignoradas, com motivo.
 */
"use strict";

// Constantes econômicas base (1.000 Runas = 800 kg = 3.500 Z = 8.000 Ptl), multiplicadas pela cotação do
// dia. O câmbio afeta também Zinthos e Petalitas: a mudança é anotada em "todas"
const BASE_RUNAS_PER_KG_FISH = 1000 / 800; // 1.25 Runas / kg
const BASE_RUNAS_PER_ZINTHOS = 1000 / 3500; // ~0.2857 Runas / Zinthos
const BASE_RUNAS_PER_JARDIM = 1000 / 8000; // 0.125 Runas / Petalita (Ptl)
const CURRENCY_REWARD_RATE_BONUS = 1.1; // +10% sobre a cotação atual ao pagar prêmios de jogos em Zinthos ou Petalitas

// Cotas diárias de economia: venda para ganhar Runas (300k/dia unificado) e caminho inverso para jogos (base 500k Zinthos, 300k Petalitas, 300 moedas, 200 iscas)
const DAILY_LIMITS = {
	venda_runas: 300000, // 300.000 ᚱ/dia (limite unificado para ganhar Runas vendendo peixes, zinthos ou petalitas)
	compra_zinthos: 500000, // Base de 500.000 Zinthos/dia (progressivo diário com inflação, inicia ~600k)
	compra_jardim: 300000, // Base de 300.000 Petalitas/dia (progressivo diário com inflação, inicia ~320k)
	compra_moedas: 300, // 300 moedas/dia no SlotsGame
	compra_iscas: 200, // 200 iscas/dia no FishingGame
	// Legado para compatibilidade:
	pesca: 300000,
	zinthos: 500000,
	jardim: 300000,
	compra: 300000
};

// Cota semanal de vendas/depósitos no RavenaBank (500.000 ᚱ base + inflação atual)
const WEEKLY_LIMITS = {
	venda_runas_base: 500000
};

// Fatores de ajuste de recompensas em Runas dos jogos
const CAP_OVERFLOW_RUNAS_FACTOR = 0.3; // Bônus de upgrades/iscas no teto da pesca reduzido para 30% do atual
const SLOTS_RUNAS_FACTOR = 0.8; // Prêmios em Runas nos slots reduzidos em 20% (80% do atual)
// Multiplicadores dedicados só a Zinthos (não inflacionam Runas/Petalitas): slots e Bolsa de Zinthos da pesca
const SLOTS_ZINTHOS_MULTIPLIER = 5;
const FISHING_ZINTHOS_MULTIPLIER = 5;

// Configurações da Loja do RavenaBank (compra de consumíveis com Runas)
const STORE_PRICES = {
	moeda: 55, // 55 Runas por moedinha de Slots
	isca: 45 // 45 Runas por isca de Pesca
};

const STORE_LIMITS = {
	dailySlotsCoins: 300, // Limite diário de 300 moedas compradas
	dailyFishingBaits: 200 // Limite diário de 200 iscas compradas
};

// Configurações e limites padrão do Jogo do Bicho em Runas
const BICHO_MULTIPLIERS = {
	grupo: 18, // 18x na Cabeça (1º prêmio)
	dezena: 60, // 60x na Cabeça
	centena: 600, // 600x na Cabeça
	milhar: 4000, // 4000x na Cabeça
	cercadoDivisor: 5 // Divisor para apostas no Cercado (1º ao 5º prêmio)
};

const BICHO_LIMITS = {
	minBet: 1000, // Aposta mínima de 1.000 ᚱ
	maxBet: 500000, // Aposta máxima de 500.000 ᚱ
	maxPayoutMultiplier: 10, // Teto de prêmio por bilhete = 10x a aposta máxima (5.000.000 ᚱ)
	maxBetsPerDraw: 10, // Máximo de bilhetes por usuário por extração
	drawHour: 19, // Horário do sorteio diário (19:00 BRT)
	drawMinute: 0,
	cutoffHour: 18, // Horário de corte das apostas (18:45 BRT)
	cutoffMinute: 45
};

/**
 * Converte uma faixa [minRunas, maxRunas] para outra moeda (Zinthos ou Petalitas) usando a cotação
 * atual (runasPerUnit) com acréscimo de bônus (padrão +10%).
 */
function convertRunasToCurrencyRange(
	minRunas,
	maxRunas,
	runasPerUnit,
	bonusFactor = CURRENCY_REWARD_RATE_BONUS
) {
	const rate = Number(runasPerUnit);
	if (!Number.isFinite(rate) || rate <= 0) {
		throw new Error(`Cotação inválida para conversão de recompensa: ${runasPerUnit}`);
	}
	const minVal = Math.max(1, Math.round((Number(minRunas) / rate) * bonusFactor));
	const maxVal = Math.max(minVal, Math.round((Number(maxRunas) / rate) * bonusFactor));
	return { min: minVal, max: maxVal };
}

/**
 * Parâmetros no formato lido pela carga (as chaves achatadas, ex. cambio.BASE_RUNAS_PER_ZINTHOS,
 * cotas.DAILY_LIMITS.venda_runas, loja.STORE_PRICES.moeda, bicho.BICHO_MULTIPLIERS.grupo, são as que aparecem nas anotações).
 */
function economyParams() {
	return {
		cambio: {
			BASE_RUNAS_PER_KG_FISH,
			BASE_RUNAS_PER_ZINTHOS,
			BASE_RUNAS_PER_JARDIM,
			CURRENCY_REWARD_RATE_BONUS
		},
		cotas: { DAILY_LIMITS, WEEKLY_LIMITS },
		loja: { STORE_PRICES, STORE_LIMITS },
		pesca: { CAP_OVERFLOW_RUNAS_FACTOR, FISHING_ZINTHOS_MULTIPLIER },
		slots: { SLOTS_RUNAS_FACTOR, SLOTS_ZINTHOS_MULTIPLIER },
		bicho: { BICHO_MULTIPLIERS, BICHO_LIMITS }
	};
}

/** Grupo de parâmetros cuja mudança afeta todas as moedas (câmbio). */
const ALL_CURRENCIES_GROUPS = ["cambio"];

module.exports = {
	BASE_RUNAS_PER_KG_FISH,
	BASE_RUNAS_PER_ZINTHOS,
	BASE_RUNAS_PER_JARDIM,
	CURRENCY_REWARD_RATE_BONUS,
	DAILY_LIMITS,
	WEEKLY_LIMITS,
	CAP_OVERFLOW_RUNAS_FACTOR,
	SLOTS_RUNAS_FACTOR,
	SLOTS_ZINTHOS_MULTIPLIER,
	FISHING_ZINTHOS_MULTIPLIER,
	STORE_PRICES,
	STORE_LIMITS,
	BICHO_MULTIPLIERS,
	BICHO_LIMITS,
	convertRunasToCurrencyRange,
	economyParams,
	ALL_CURRENCIES_GROUPS
};

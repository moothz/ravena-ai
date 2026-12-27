// src/functions/FishingGame.js
const path = require("path");
const { botUrl } = require("../utils/botDomain");
const fs = require("fs").promises;
const fsSync = require("fs");
const { createCanvas, loadImage, registerFont } = require("canvas");
const Logger = require("../utils/Logger");
const Command = require("../models/Command");
const Database = require("../utils/Database");
const AdminUtils = require("../utils/AdminUtils");
const { normalizeFishName, fishMatchesAnyLockRule } = require("../utils/fishLock");
const bonsaiModule = require("./BonsaiCommands");
const ReturnMessage = require("../models/ReturnMessage");
const ProfilePictureHelper = require("../utils/ProfilePictureHelper");
const LLMService = require("../services/LLMService");
const GameEventService = require("../services/GameEventService");
const {
	CAP_OVERFLOW_RUNAS_FACTOR,
	FISHING_ZINTHOS_MULTIPLIER,
	BASE_RUNAS_PER_ZINTHOS,
	BASE_RUNAS_PER_JARDIM,
	convertRunasToCurrencyRange
} = require("../services/economyConstants");
const { broadcastToWhatsAppNoticeChannels } = require("../utils/BroadcastHelper");
const telemetry = require("../telemetry");

const logger = new Logger("fishing-game");

const database = Database.getInstance();
const adminUtils = AdminUtils.getInstance();
const dbName = "fishing";

// Initialize Database
database.getSQLiteDb(
	dbName,
	`
    CREATE TABLE IF NOT EXISTS fishing_users (
        user_id TEXT PRIMARY KEY,
        name TEXT,
        baits INTEGER DEFAULT 7,
        last_bait_regen INTEGER,
        total_weight REAL DEFAULT 0,
        inventory_weight REAL DEFAULT 0,
        total_catches INTEGER DEFAULT 0,
        total_baits_used INTEGER DEFAULT 0,
        total_trash_caught INTEGER DEFAULT 0,
        biggest_fish_json TEXT
    );
    CREATE TABLE IF NOT EXISTS fishing_inventory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        name TEXT,
        weight REAL,
        is_rare INTEGER,
        timestamp INTEGER,
        emoji TEXT,
        data_json TEXT
    );
    CREATE TABLE IF NOT EXISTS fishing_group_stats (
        group_id TEXT,
        user_id TEXT,
        name TEXT,
        total_weight REAL DEFAULT 0,
        total_catches INTEGER DEFAULT 0,
        biggest_fish_json TEXT,
        PRIMARY KEY (group_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS fishing_legendary_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fish_name TEXT,
        weight REAL,
        user_id TEXT,
        user_name TEXT,
        group_id TEXT,
        group_name TEXT,
        timestamp INTEGER,
        image_name TEXT
    );
    CREATE TABLE IF NOT EXISTS fishing_buffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        effect_type TEXT,
        is_debuff INTEGER DEFAULT 0,
        value REAL,
        min_value REAL,
        max_value REAL,
        remaining_uses INTEGER,
        original_name TEXT
    );
    -- Tabelas de Histórico para Reset Anual
    CREATE TABLE IF NOT EXISTS fishing_users_history (
        user_id TEXT,
        name TEXT,
        total_weight REAL,
        total_catches INTEGER,
        total_baits_used INTEGER,
        total_trash_caught INTEGER,
        year INTEGER,
        PRIMARY KEY (user_id, year)
    );
    CREATE TABLE IF NOT EXISTS fishing_group_stats_history (
        group_id TEXT,
        user_id TEXT,
        name TEXT,
        total_weight REAL,
        total_catches INTEGER,
        biggest_fish_json TEXT,
        year INTEGER,
        PRIMARY KEY (group_id, user_id, year)
    );
`
);

// Ensure Schema Changes and Initializations
(async () => {
	try {
		// Migration: Add year column to legendary history
		await database.dbRun(dbName, "ALTER TABLE fishing_legendary_history ADD COLUMN year INTEGER");
	} catch (e) {
		// Ignore if column already exists
	}
	try {
		// Migration: Add is_locked to fishing_inventory
		await database.dbRun(
			dbName,
			"ALTER TABLE fishing_inventory ADD COLUMN is_locked INTEGER DEFAULT 0"
		);
	} catch (e) {
		// Ignore if column already exists
	}
	try {
		await database.dbRun(
			dbName,
			`CREATE TABLE IF NOT EXISTS fishing_locked_rules (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				user_id TEXT,
				fish_name TEXT,
				weight REAL,
				created_at INTEGER
			)`
		);
	} catch (e) {
		// Ignore
	}
	try {
		const fontsDir = path.join(database.databasePath, "fonts");
		await fs.mkdir(fontsDir, { recursive: true });
	} catch (e) {
		// Ignore
	}
})();

// --- CONSTANTES DO JOGO ---
const DIFFICULTY_THRESHOLD = 80;
const FISHING_COOLDOWN = 5;
const MIN_FISH_WEIGHT = 1;
const MAX_FISH_WEIGHT = 30;
const MAX_FISH_PER_USER = 10;
const MAX_BAITS = 5;
const BAIT_REGEN_TIME = 60 * 60 * 1;

// Armazena os cooldowns de pesca (Cache em memória é aceitável para cooldowns de curto prazo)
const fishingCooldowns = {};
// Armazena confirmações pendentes de abandono de inventário (1 minuto)
const abandonConfirmations = new Map();
// Ajustado escala de mensagens para o novo peso máximo
const weightScaleMsgs = [180, 150, 120, 100, 80, 60];

// --- CONFIGURAÇÕES DE PEIXES E ITENS ---

// Peixes raríssimos e seus pesos adicionais
const RARE_FISH = [
	{
		name: "Cthulhu",
		chance: 0.000003,
		monthlyLimit: 1,
		weightBonus: 26665,
		emoji: "🐙",
		description: "cosmic horror, tentacles on face, giant wings, green scaly humanoid dragon"
	},
	{
		name: "Jörmungandr",
		chance: 0.000005,
		monthlyLimit: 1,
		weightBonus: 17200,
		emoji: "🌏",
		description: "world serpent, colossal sea snake, glowing blue scales, ancient runes"
	},
	{
		name: "Ryūjin",
		chance: 0.00001,
		monthlyLimit: 1,
		weightBonus: 12050,
		emoji: "⛩️",
		description: "Japanese sea dragon, long serpentine body, holding a tide jewel, regal and divine"
	},
	{
		name: "Dai Gum Loong",
		chance: 0.00001,
		monthlyLimit: 1,
		weightBonus: 9100,
		emoji: "🐲",
		description: "giant golden Chinese dragon, five-clawed, whiskers, flowing mane, majestic"
	},
	{
		name: "Godzilla",
		chance: 0.00001,
		monthlyLimit: 1,
		weightBonus: 8190,
		emoji: "🦖",
		description: "king of monsters, giant prehistoric lizard, jagged dorsal fins, blue atomic glow"
	},
	{
		name: "Leviathan",
		chance: 0.00001,
		monthlyLimit: 1,
		weightBonus: 7280,
		emoji: "🐉",
		description:
			"biblical sea monster, armored plates, multi-headed, fire and steam emerging from scales"
	},
	{
		name: "Bakunawa",
		chance: 0.000015,
		monthlyLimit: 1,
		weightBonus: 7020,
		emoji: "🌑",
		description:
			"moon-swallowing sea serpent, giant gills, dragon-like features, Filipino mythology"
	},
	{
		name: "Hydra",
		chance: 0.000015,
		monthlyLimit: 1,
		weightBonus: 5005,
		emoji: "🐍",
		description:
			"multi-headed serpentine beast, green and purple scales, toxic breath, swampy atmosphere"
	},
	{
		name: "Charybdis",
		chance: 0.000015,
		monthlyLimit: 1,
		weightBonus: 5980,
		emoji: "⌛️",
		description:
			"sentient massive whirlpool, rows of sharp teeth inside a vortex, sucking everything in"
	},
	{
		name: "Megalodon",
		chance: 0.000015,
		monthlyLimit: 1,
		weightBonus: 5460,
		emoji: "🦈",
		description: "prehistoric apex predator shark, massive jaws, battle scars, dark gray skin"
	},
	{
		name: "Aspidochelone",
		chance: 0.000018,
		monthlyLimit: 1,
		weightBonus: 4290,
		emoji: "🏝️",
		description:
			"island-sized turtle, trees and greenery on its back, coral-covered shell, ancient eyes"
	},
	{
		name: "Kraken",
		chance: 0.00002,
		monthlyLimit: 1,
		weightBonus: 6825,
		emoji: "🦑",
		description: "colossal cephalopod, massive powerful tentacles, beak, dark ink clouds around it"
	},
	{
		name: "Makara",
		chance: 0.000021,
		monthlyLimit: 1,
		weightBonus: 3705,
		emoji: "🐊",
		description:
			"hybrid creature, crocodile body, elephant trunk, fish tail, ornate Hindu ornaments"
	},
	{
		name: "Umibōzu",
		chance: 0.000024,
		monthlyLimit: 1,
		weightBonus: 3250,
		emoji: "🌫️",
		description:
			"giant shadowy sea spirit, smooth bald head, glowing white eyes, emerging from dark water"
	},
	{
		name: "Nessie",
		chance: 0.000025,
		monthlyLimit: 1,
		weightBonus: 4095,
		emoji: "🦕",
		description:
			"long-necked lake monster, plesiosaur body, dark green skin, elusive and mysterious"
	},
	{
		name: "Taniwha",
		chance: 0.000028,
		monthlyLimit: 1,
		weightBonus: 4550,
		emoji: "🗿",
		description: "Maori guardian spirit, lizard-whale hybrid, tribal tattoo-like patterns on skin"
	},
	{
		name: "Moby Dick",
		chance: 0.00003,
		monthlyLimit: 1,
		weightBonus: 2795,
		emoji: "🐳",
		description:
			"monstrous white sperm whale, scarred head, broken harpoons and ropes stuck in back"
	},
	{
		name: "Kelpie",
		chance: 0.000035,
		monthlyLimit: 1,
		weightBonus: 2210,
		emoji: "🐎",
		description: "shapeshifting water horse, seaweed mane, webbed hooves, predatory look"
	},
	{
		name: "Sedna",
		chance: 0.000045,
		monthlyLimit: 1,
		weightBonus: 1690,
		emoji: "🧜‍♀️",
		description:
			"Inuit sea goddess, mermaid-like, long black hair flowing in water, seals and walruses around her"
	},
	{
		name: "Baleia",
		chance: 0.00005,
		monthlyLimit: 2,
		weightBonus: 1200,
		emoji: "🐋",
		description: "majestic giant blue whale, immense scale, barnacles on skin, graceful movement"
	}
];

// Itens de lixo que podem ser pescados
const TRASH_ITEMS = [
	{ name: "Bota velha", emoji: "👢" },
	{ name: "Sacola plástica", emoji: "🛍️" },
	{ name: "Latinha", emoji: "🥫" },
	{ name: "Mochila rasgada", emoji: "🎒" },
	{ name: "Saco de lixo", emoji: "🧹" },
	{ name: "Pneu furado", emoji: "🛞" },
	{ name: "Garrafa vazia", emoji: "🍾" },
	{ name: "Chapéu de pirata", emoji: "👒" },
	{ name: "Celular quebrado", emoji: "📱" },
	{ name: "Relógio parado", emoji: "⌚" },
	{ name: "Bebê Reborn", emoji: "👶" },
	{ name: "Faca Velha", emoji: "🔪" },
	{ name: "Tesoura Enferrujada", emoji: "✂" },
	{ name: "Cadeado Sem Chave", emoji: "🔒" },
	{ name: "Botão de salvar?", emoji: "💾" },
	{ name: "Hétero", emoji: "🔝" },
	{ name: "Microscópio Sujo", emoji: "🔬" },
	{ name: "Extintor Velho", emoji: "🧯" },
	{ name: "Camisinha Furada", emoji: "🎈" },
	{ name: "Conta de Energia", emoji: "📜" },
	{ name: "Conta de Água", emoji: "📜" },
	{ name: "Boleto do Condomínio", emoji: "📜" },
	{ name: "Siso Cariado", emoji: "🦷" },
	{ name: "Maiô Rasgado", emoji: "🩱" },
	{ name: "Biquíni", emoji: "👙" },
	{ name: "Anel de Plástico", emoji: "💍" },
	{ name: "Fita Mimosa", emoji: "🎗" },
	{ name: "Boia Seca", emoji: "🛟" },
	{ name: "Relógio Enferrujado", emoji: "⏲" },
	{ name: "Imã", emoji: "🧲" },
	{ name: "Tijolo 6 Furo", emoji: "🧱" },
	{ name: "Chapa de Raio X", emoji: "🩻" },
	{ name: "Fita Fofinha", emoji: "🎀" },
	{ name: "CD do Araketu", emoji: "💿" },
	{ name: "Vinil da Xuxa", emoji: "💽" },
	{ name: "Tamagotchi sem bateria", emoji: "🤖" },
	{ name: "Cartucho de Polystation", emoji: "🕹️" },
	{ name: "Nota de 3 reais", emoji: "💸" },
	{ name: "Meia furada", emoji: "🧦" },
	{ name: "Cigarro de paieiro apagado", emoji: "🚬" },
	{ name: "Panela de pressão sem pino", emoji: "🥘" },
	{ name: "Controle remoto universal que não funciona", emoji: "📺" },
	{ name: "Convite de casamento de 2005", emoji: "💌" },
	{ name: "Resto de marmita", emoji: "🥡" },
	{ name: "Espelho quebrado", emoji: "🪞" },
	{ name: "Baralho faltando carta", emoji: "🃏" },
	{ name: "Pente sem dente", emoji: "🪮" },
	{ name: "Óculos sem lente", emoji: "👓" },
	{ name: "Pacote da Shopee", emoji: "📦" },
	{ name: "Pacote da OLX", emoji: "📦" },
	{ name: "Pacote do Mercado Livre", emoji: "📦" },
	{ name: "Pacote do AliExpress", emoji: "📦" },
	{ name: "Pacote da Amazon", emoji: "📦" },
	{ name: "Chinelo Havaiana (só o pé esquerdo)", emoji: "🩴" },
	{ name: "Chinelo Havaiana (só o pé direito)", emoji: "🩴" },
	{ name: "Bola 8 de Bilhar", emoji: "🎱" },
	{ name: "Ursinho de Pelúcia Encharcado", emoji: "🧸" },
	{ name: "Semáforo (Como isso veio parar aqui?)", emoji: "🚦" },
	{ name: "Caixão de Vampiro (miniatura)", emoji: "🧛" },
	{ name: "DVD Pirata do Shrek", emoji: "📀" },
	{ name: "Estátua da Liberdade de Plástico", emoji: "🗽" },
	{ name: "Cérebro em Formol (Credo!)", emoji: "🧠" },
	{ name: "Remo Quebrado", emoji: "🛶" },
	{ name: "Skate sem Rodas", emoji: "🛹" },
	{ name: "Assento Sanitário", emoji: "🚽" },
	{ name: "Escudo Medieval de Isopor", emoji: "🛡️" },
	{ name: "Cabeça da Ilha de Páscoa (Peso de papel)", emoji: "🗿" },
	{ name: "Teste de DNA (Negativo)", emoji: "🧬" },
	{ name: "Peruca de Sereia", emoji: "🧜‍♀️" },
	{ name: "Múmia de Gato", emoji: "🐈‍⬛" },
	{ name: "Cabo USB que não conecta", emoji: "🔌" },
	{ name: "Pizza de Ontem (Molhada)", emoji: "🍕" }
];

// Upgrades para pesca
const UPGRADES = [
	{
		name: "Sonar Portátil",
		chance: 0.02,
		emoji: "📡",
		effect: "guaranteed_weight",
		minValue: 40,
		maxValue: 90,
		description:
			"Garante que o peso base do próximo peixe seja de 40kg a 90kg (antes dos outros buffs aumentarem ainda mais!)."
	},
	{
		name: "Minhocão",
		chance: 0.05,
		emoji: "🐛",
		effect: "next_fish_bonus",
		minValue: 10,
		maxValue: 30,
		description: "Adiciona um bônus de 10 a 30kg ao próximo peixe."
	},
	{
		name: "Chapéu de Pescador",
		chance: 0.05,
		emoji: "👒",
		effect: "weight_boost",
		value: 0.2,
		duration: 3,
		description: "Aumenta o peso dos próximos 3 peixes em 20%."
	},
	{
		name: "Carretel",
		chance: 0.02,
		emoji: "🧵",
		effect: "weight_boost",
		value: 0.75,
		duration: 3,
		description: "Aumenta o peso dos próximos 3 peixes em 75%."
	},
	{
		name: "Pacote de Iscas",
		chance: 0.1,
		emoji: "🎁",
		effect: "extra_baits",
		minValue: 1,
		maxValue: 3,
		description: "Ganha de 1 a 3 iscas extras."
	},
	//{ name: "Amuleto do Pescador", chance: 0.01, emoji: "🧿", effect: "rare_chance_boost", value: 0.0003, duration: 5, description: "Aumenta a chance de encontrar peixes raros nas próximas 5 pescarias." },
	//{ name: "Isca de Diamante", chance: 0.005, emoji: "💎", effect: "rare_chance_boost", value: 0.001, duration: 3, description: "Aumenta drasticamente a chance de raros por 3 pescarias." },
	//{ name: "Licença de Pesca Premium", chance: 0.03, emoji: "📜", effect: "cooldown_reduction", value: 0.5, duration: 5, description: "Reduz o tempo de espera para pescar em 50% nas próximas 5 pescarias." },
	{
		name: "Ficha de Cassino",
		chance: 0.04,
		emoji: "🎰",
		effect: "slots_coins",
		minValue: 1,
		maxValue: 5,
		description: "Ganha de 1 a 5 moedinhas para usar no !slots!"
	},
	{
		name: "Carteira Furada",
		chance: 0.04,
		emoji: "👛",
		effect: "bank_runas",
		minValue: 50,
		maxValue: 500,
		description: "Ganha de 50 a 500 Runas creditadas no RavenaBank!"
	},
	{
		name: "Bolsa de Zinthos",
		chance: 0.04,
		emoji: "💜",
		effect: "waifu_zinthos",
		minRunasBase: 50,
		maxRunasBase: 500,
		description: "Ganha Zinthos no Waifuletes (equivalente a 50–500 Runas pela cotação atual +10%)!"
	},
	{
		name: "Pote de Petalitas",
		chance: 0.04,
		emoji: "🌸",
		effect: "jardim_petalitas",
		minRunasBase: 50,
		maxRunasBase: 500,
		description:
			"Ganha Petalitas no Jardim das Sombras (equivalente a 50–500 Runas pela cotação atual +10%)!"
	},
	{
		name: "Balança Adulterada",
		chance: 0.01,
		emoji: "⚖️",
		effect: "weight_boost",
		value: 1.5,
		duration: 1,
		description: "Aumenta o peso do próximo peixe em 150%!"
	},
	//{ name: "Energético de Pescador", chance: 0.02, emoji: "⚡", effect: "cooldown_reduction", value: 0.9, duration: 2, description: "Reduz o tempo de espera em 90% nas próximas 2 pescarias." },
	{
		name: "Anzol de Titânio",
		chance: 0.025,
		emoji: "🔩",
		effect: "bait_on_trash",
		duration: 10,
		description: "Evita a perda de isca ao pescar lixo pelas próximas 10 vezes."
	},

	{
		name: "Bolso de Pesca",
		chance: 0.008,
		emoji: "👖",
		effect: "inventory_slot",
		value: 1,
		description: "Aumenta seu inventário em 1."
	},
	{
		name: "Calça de Pesca",
		chance: 0.004,
		emoji: "👖",
		effect: "inventory_slot",
		value: 2,
		description: "Aumenta seu inventário em 2."
	},
	{
		name: "Mochilão",
		chance: 0.0001,
		emoji: "🎒",
		effect: "inventory_slot",
		value: 4,
		description: "Aumenta seu inventário em 4."
	},

	{
		name: "Pochete de Iscas",
		chance: 0.0056,
		emoji: "👜",
		effect: "max_baits",
		value: 1,
		description: "Aumenta seu limite de iscas em 1."
	},
	{
		name: "Caixa de Iscas",
		chance: 0.0028,
		emoji: "🧰",
		effect: "max_baits",
		value: 2,
		description: "Aumenta seu limite de iscas em 2."
	},
	{
		name: "Viveiro Portátil",
		chance: 0.0005,
		emoji: "⛲",
		effect: "max_baits",
		value: 4,
		description: "Aumenta seu limite de iscas em 4."
	},
	{
		name: "Rede de Pesca",
		chance: 0.02,
		emoji: "🕸️",
		effect: "fishing_net",
		value: 0.25,
		minValue: 25,
		maxValue: 25,
		description: "Adiciona 25% de eficiência na pesca com rede (!pesca-rede)."
	},
	{
		name: "Areias do Tempo",
		chance: 0.00005,
		emoji: "⏳",
		effect: "waifu_shop_item",
		shopPool: "sands_of_time",
		description:
			"Ganha 1x Areias do Tempo no inventário do Waifuletes (reseta cooldowns de casamento)!"
	},
	{
		name: "Jogo de Dados",
		chance: 0.0005,
		emoji: "🎲",
		effect: "waifu_shop_item",
		shopPool: "dice_pack",
		description: "Ganha 1x Jogo de Dados no inventário do Waifuletes (+9 rolls)!"
	},
	{
		name: "Background de Harém",
		chance: 0.001,
		emoji: "🎨",
		effect: "waifu_shop_item",
		shopPool: "background_normal",
		description:
			"Ganha 1 Background aleatório (sólido, gradiente ou texturizado) para o seu harém no Waifuletes!"
	},
	{
		name: "Background Animado",
		chance: 0.0005,
		emoji: "✨",
		effect: "waifu_shop_item",
		shopPool: "background_animated",
		description: "Ganha 1 Background Animado raro para o seu harém no Waifuletes!"
	}
];

// Downgrades para pesca
const DOWNGRADES = [
	{
		name: "Mina Aquática",
		chance: 0.0003,
		emoji: "💣",
		effect: "clear_inventory",
		description: "Esvazia seu inventário de peixes."
	},
	{
		name: "Vela Acesa do 𝒸𝒶𝓅𝒾𝓇𝑜𝓉𝑜",
		chance: 0.006,
		emoji: "🕯",
		effect: "weight_loss",
		value: -0.4,
		duration: 3,
		description: "sǝxᴉǝd Ɛ soɯᴉxóɹd sop osǝd o znpǝɹ"
	},
	{
		name: "Tartaruga Gulosa",
		chance: 0.015,
		emoji: "🐢",
		effect: "remove_baits",
		minValue: 1,
		maxValue: 3,
		description: "Remove de 1 a 3 iscas."
	},
	{
		name: "Anzol Enferrujado",
		chance: 0.02,
		emoji: "🪝",
		effect: "bait_on_trash",
		duration: 3,
		description: "Você não perde a isca ao pescar lixo nas próximas 3 vezes que isso acontecer."
	},
	{
		name: "Fiscalização Ambiental",
		chance: 0.005,
		emoji: "👮",
		effect: "longer_cooldown",
		value: 3,
		duration: 3,
		description: "Aumenta o tempo de espera para pescar em 3x nas próximas 3 pescarias."
	},
	{
		name: "Enchente Súbita",
		chance: 0.01,
		emoji: "🌊",
		effect: "lose_smallest_fish",
		description: "A correnteza levou seu peixe mais leve embora."
	},
	{
		name: "Gato Ladrão",
		chance: 0.01,
		emoji: "🐈",
		effect: "lose_recent_fish",
		description: "Um gato pulou e roubou o peixe que você acabou de pegar!"
	},
	{
		name: "Balde Furado",
		chance: 0.02,
		emoji: "🗑️",
		effect: "remove_baits",
		minValue: 2,
		maxValue: 4,
		description: "Seu balde furou! Você perdeu entre 2 e 4 iscas."
	},
	{
		name: "Olho Gordo",
		chance: 0.03,
		emoji: "🧿",
		effect: "weight_loss",
		value: -0.8,
		duration: 2,
		description: "O olho gordo dos invejosos reduziu 80% do peso dos seus próximos 2 peixes."
	}
];

//
RARE_FISH.sort((a, b) => a.chance - b.chance);
UPGRADES.sort((a, b) => a.chance - b.chance);
DOWNGRADES.sort((a, b) => a.chance - b.chance);

const DEFAULT_GLOBAL_FACTORS = {
	trashChance: 1.0,
	buffChance: 1.0,
	debuffChance: 0.8,
	rareFishChance: 1.65,
	// Redutor aplicado à chance dos lendários fora da "reta final" do mês (ver getLegendaryChanceFactor).
	legendaryPaceFactor: 0.3,
	weightFactor: 1.0
};

// --- RITMO MENSAL DOS LENDÁRIOS ---
// Com a chance cheia (rareFishChance 1.65), o estoque mensal de lendários (21 unidades) se esgotava
// por volta do dia 11. Modelando cada lendário como um processo de Poisson (taxa = chance × arremessos/dia),
// isso equivale a ~20 mil arremessos/dia. Como o tempo de esgotamento escala com 1/chance, aplicar
// o fator 0.3 leva a mediana de esgotamento para ~37 dias (P(acabar antes do dia 25) ≈ 24%), garantindo
// que os lendários durem pelo menos ~25 dias na maioria dos meses. Nos últimos 5 dias do mês a chance
// original volta a valer (boost) para que o estoque restante seja disputado antes da virada.
const LEGENDARY_BOOST_DAYS = 5;

function getDaysInMonth(date = new Date()) {
	return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
}

/**
 * Início (00:00) do período de boost dos lendários no mês da data informada.
 */
function getLegendaryBoostStart(date = new Date()) {
	const firstBoostDay = getDaysInMonth(date) - LEGENDARY_BOOST_DAYS + 1;
	return new Date(date.getFullYear(), date.getMonth(), firstBoostDay);
}

function isLegendaryBoostActive(date = new Date()) {
	return date.getTime() >= getLegendaryBoostStart(date).getTime();
}

/**
 * Fator multiplicativo efetivo aplicado à chance base de cada lendário.
 * Fora do boost: rareFishChance × legendaryPaceFactor. Nos últimos 5 dias: rareFishChance (chance original).
 */
function getLegendaryChanceFactor(date = new Date()) {
	const base = DEFAULT_GLOBAL_FACTORS.rareFishChance;
	if (isLegendaryBoostActive(date)) return base;
	const pace = Number(DEFAULT_GLOBAL_FACTORS.legendaryPaceFactor);
	return base * (Number.isFinite(pace) && pace > 0 ? pace : 1);
}

/**
 * Linha informativa sobre a fase atual da chance dos lendários (para !pesca-info / !pesca-lendas).
 */
function getLegendaryPhaseLine(date = new Date()) {
	const boostStart = getLegendaryBoostStart(date);
	const monthEnd = new Date(date.getFullYear(), date.getMonth(), getDaysInMonth(date));
	const fmt = (d) => d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
	if (isLegendaryBoostActive(date)) {
		return `🔥 _Reta final do mês: chance dos lendários restaurada ao valor original até ${fmt(monthEnd)}!_`;
	}
	return `🌙 _Chance dos lendários reduzida até ${fmt(new Date(boostStart.getTime() - 1))}. De ${fmt(boostStart)} a ${fmt(monthEnd)} ela volta ao valor original!_`;
}

/**
 * Formata a chance percentual de um lendário com o fator vigente (e multiplicador de evento).
 */
function formatLegendaryChance(fish, eventMult = 1) {
	return formatTinyPercent(fish.chance * 100 * getLegendaryChanceFactor() * eventMult);
}

function formatTinyPercent(chancePct) {
	return (
		(chancePct < 0.001 ? chancePct.toFixed(6) : chancePct.toFixed(5))
			.replace(/0+$/, "")
			.replace(/\.$/, "") + "%"
	);
}

/**
 * Chance efetiva (em %) com que um lendário foi fisgado. getRandomFish já devolve `chance` com todos os
 * fatores aplicados (ritmo do mês, buffs e eventos); para peixes sem esse dado usa a chance vigente.
 */
function getCaughtLegendaryChanceText(rareFish) {
	if (typeof rareFish?.chance === "number" && rareFish.chance > 0) {
		return formatTinyPercent(rareFish.chance * 100);
	}
	const def = RARE_FISH.find((f) => f.name === rareFish?.name);
	return def ? formatLegendaryChance(def) : "?%";
}

// --- LIMITES ABSOLUTOS DE ITENS DE PESCA ---
const INVENTORY_HARD_CAP = 500; // Capacidade máxima do inventário de peixes (base + itens de espaço)
const BAITS_HARD_CAP = 300; // Teto de iscas: limite de capacidade e de iscas guardadas

// Ao atingir o teto, itens de capacidade/iscas viram Runas. Calibração pela Carteira Furada: ela rende em
// média (50+500)/2 × 4% ≈ 11 ᚱ por arremesso. Cada grupo de teto (slots de inventário, limite de iscas e
// iscas guardadas) passa a render, somado, no máximo esse mesmo valor esperado por arremesso — dividido
// igualmente entre os itens do grupo, então o valor de cada item é inversamente proporcional à sua chance:
//   runas(item) = 11 ᚱ / nº de itens do grupo / chance(item)   (arredondado para múltiplos de 50)
// Assim, quem está no teto ganha ~22 ᚱ extras por arremesso (~33 ᚱ por isca na rede), abaixo do preço da
// isca no RavenaBank (45 ᚱ): não há arbitragem de comprar iscas para "farmar" conversões.
const CAP_CONVERTIBLE_EFFECTS = ["inventory_slot", "max_baits", "extra_baits"];

function getCarteiraRunasPerCast() {
	const carteira = UPGRADES.find((u) => u.effect === "bank_runas");
	if (!carteira) return 0;
	return ((carteira.minValue + carteira.maxValue) / 2) * carteira.chance;
}

function computeOverflowRunasValue(item) {
	const groupSize = UPGRADES.filter((u) => u.effect === item?.effect).length || 1;
	if (!item?.chance) return Math.max(1, Math.round(50 * CAP_OVERFLOW_RUNAS_FACTOR));
	const baseVal = Math.max(
		50,
		Math.round(getCarteiraRunasPerCast() / groupSize / item.chance / 50) * 50
	);
	return Math.max(1, Math.round(baseVal * CAP_OVERFLOW_RUNAS_FACTOR));
}

// Inventário: Bolso 450 | Calça 900 | Mochilão 36.650 — Limite de iscas: Pochete 650 | Caixa 1.300 |
// Viveiro 7.350 — Iscas guardadas: Pacote de Iscas 100 (≈50 ᚱ por isca)
const CAP_OVERFLOW_RUNAS = Object.fromEntries(
	UPGRADES.filter((u) => CAP_CONVERTIBLE_EFFECTS.includes(u.effect)).map((u) => [
		u.name,
		computeOverflowRunasValue(u)
	])
);

function getItemUnits(item) {
	if (item.effect === "extra_baits") return (item.minValue + item.maxValue) / 2;
	return item.value || 1;
}

/**
 * Runas por unidade excedente de um efeito (slot, capacidade de isca ou isca avulsa).
 * Com itemName (item pescado), usa o valor daquele item. Sem ele (bônus de doação, colheita da fazenda,
 * admin), usa o item mais comum do efeito — o valor por unidade mais conservador, para que fontes que
 * sorteiam itens raros com chance alta (ex.: Mochilão na fazenda) não gerem Runas em excesso.
 */
function getOverflowRunasPerUnit(effect, itemName = null) {
	const candidates = UPGRADES.filter((u) => u.effect === effect);
	if (candidates.length === 0) return 0;
	const item =
		(itemName && candidates.find((u) => u.name === itemName)) ||
		candidates.reduce((best, u) => (u.chance > best.chance ? u : best), candidates[0]);
	return CAP_OVERFLOW_RUNAS[item.name] / getItemUnits(item);
}

/**
 * Credita no RavenaBank as runas da conversão de itens que excederam o teto.
 * @returns {Promise<{runas:number, balance:number|null}>}
 */
async function creditOverflowRunas(userId, effect, excessUnits, itemName, source) {
	const runas = Math.round(getOverflowRunasPerUnit(effect, itemName) * excessUnits);
	if (runas <= 0) return { runas: 0, balance: null };
	try {
		const BankService = require("../services/BankService");
		const bankData = await BankService.creditRunas(userId, runas, {
			recordTransaction: true,
			source: source || `fishing_cap_${effect}`
		});
		return { runas, balance: bankData?.runas ?? null };
	} catch (bankErr) {
		logger.error(
			`[FishingGame] Falha ao creditar ${runas} runas de conversão (${effect}) para ${userId}: ${bankErr.message}`
		);
		return { runas: 0, balance: null };
	}
}

function formatRunas(value) {
	return `${Number(value || 0).toLocaleString("pt-BR")} ᚱ`;
}

// --- HELPER FUNCTIONS FOR DB ---

async function getUserData(userId) {
	//logger.debug(`[fishing][getUserData] ${userId}`);
	const row = await database.dbGet(dbName, "SELECT * FROM fishing_users WHERE user_id = ?", [
		userId
	]);
	if (!row) return null;

	// Load inventory
	const fishes = await database.dbAll(dbName, "SELECT * FROM fishing_inventory WHERE user_id = ?", [
		userId
	]);
	const parsedFishes = fishes.map((f) => {
		const data = JSON.parse(f.data_json || "{}");
		return {
			...data,
			name: f.name,
			weight: f.weight,
			isRare: !!f.is_rare,
			isLocked: !!f.is_locked,
			emoji: f.emoji,
			timestamp: f.timestamp,
			dbId: f.id
		};
	});

	// Load buffs
	const buffs = await database.dbAll(
		dbName,
		"SELECT * FROM fishing_buffs WHERE user_id = ? AND is_debuff = 0",
		[userId]
	);
	const parsedBuffs = buffs.map((b) => ({
		type: b.effect_type,
		value: b.value,
		minValue: b.min_value,
		maxValue: b.max_value,
		remainingUses: b.remaining_uses,
		originalName: b.original_name,
		dbId: b.id
	}));

	// Load debuffs
	const debuffs = await database.dbAll(
		dbName,
		"SELECT * FROM fishing_buffs WHERE user_id = ? AND is_debuff = 1",
		[userId]
	);
	const parsedDebuffs = debuffs.map((b) => ({
		type: b.effect_type,
		value: b.value,
		minValue: b.min_value,
		maxValue: b.max_value,
		remainingUses: b.remaining_uses,
		originalName: b.original_name,
		dbId: b.id
	}));

	return {
		userId: row.user_id,
		name: row.name,
		baits: row.baits,
		lastBaitRegen: row.last_bait_regen,
		totalWeight: row.total_weight,
		inventoryWeight: row.inventory_weight,
		totalCatches: row.total_catches,
		totalBaitsUsed: row.total_baits_used,
		totalTrashCaught: row.total_trash_caught,
		biggestFish: JSON.parse(row.biggest_fish_json || "null"),
		fishes: parsedFishes,
		buffs: parsedBuffs,
		debuffs: parsedDebuffs
	};
}

async function saveUserData(userData) {
	// Note: Inventory and Buffs should be handled by specific insert/delete queries during gameplay for performance.
	// This function updates the main user stats.
	await database.dbRun(
		dbName,
		`INSERT OR REPLACE INTO fishing_users 
        (user_id, name, baits, last_bait_regen, total_weight, inventory_weight, total_catches, total_baits_used, total_trash_caught, biggest_fish_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			userData.userId,
			userData.name,
			userData.baits,
			userData.lastBaitRegen,
			userData.totalWeight,
			userData.inventoryWeight,
			userData.totalCatches,
			userData.totalBaitsUsed,
			userData.totalTrashCaught,
			JSON.stringify(userData.biggestFish)
		]
	);
}

async function updateGroupStats(groupId, userId, userName, weightToAdd, isCatch, biggestFish) {
	const row = await database.dbGet(
		dbName,
		"SELECT * FROM fishing_group_stats WHERE group_id = ? AND user_id = ?",
		[groupId, userId]
	);
	let totalWeight = row ? row.total_weight : 0;
	let totalCatches = row ? row.total_catches : 0;
	let currentBiggest = row ? JSON.parse(row.biggest_fish_json || "null") : null;

	if (isCatch) {
		totalWeight += weightToAdd;
		totalCatches += 1;
		if (!currentBiggest || (biggestFish && biggestFish.weight > currentBiggest.weight)) {
			currentBiggest = biggestFish;
		}
	} else {
		// Removed fish or trash
		totalWeight -= weightToAdd;
		totalCatches -= 1;
	}

	await database.dbRun(
		dbName,
		`INSERT OR REPLACE INTO fishing_group_stats 
        (group_id, user_id, name, total_weight, total_catches, biggest_fish_json)
        VALUES (?, ?, ?, ?, ?, ?)`,
		[groupId, userId, userName, totalWeight, totalCatches, JSON.stringify(currentBiggest)]
	);
}

/**
 * Soma no banco o valor de buffs permanentes de capacidade (inventory_slot / max_baits) do usuário.
 */
async function getPermanentBuffTotal(userId, effectType) {
	const userIds = getAllFishingUserIds(userId);
	const placeholders = userIds.map(() => "?").join(",");
	const row = await database.dbGet(
		dbName,
		`SELECT COALESCE(SUM(value), 0) as total FROM fishing_buffs
		 WHERE user_id IN (${placeholders}) AND is_debuff = 0 AND effect_type = ? AND remaining_uses > 0`,
		[...userIds, effectType]
	);
	return Number(row?.total) || 0;
}

/**
 * Quanto ainda cabe de um buff de capacidade antes de atingir o teto absoluto.
 */
async function getCapacityRoom(userId, effectType) {
	const current = await getPermanentBuffTotal(userId, effectType);
	if (effectType === "inventory_slot") {
		return Math.max(0, INVENTORY_HARD_CAP - MAX_FISH_PER_USER - current);
	}
	if (effectType === "max_baits") {
		return Math.max(0, BAITS_HARD_CAP - MAX_BAITS - current);
	}
	return Infinity;
}

/**
 * Adiciona um buff/debuff. Buffs de capacidade (inventory_slot / max_baits) respeitam os tetos
 * INVENTORY_HARD_CAP / BAITS_HARD_CAP: o excedente é convertido em Runas no RavenaBank.
 * Vale para qualquer origem (pescaria, bônus de doação, colheita da fazenda, admin).
 * options.valueByItem: converte pelo valor do item específico (só para itens pescados).
 * @returns {Promise<{applied:number, overflow:number, runas:number, balance:number|null}>}
 */
async function addBuff(userId, buff, isDebuff, options = {}) {
	const result = { applied: buff?.value ?? 0, overflow: 0, runas: 0, balance: null };

	if (!isDebuff && (buff?.type === "inventory_slot" || buff?.type === "max_baits")) {
		const units = Number(buff.value) || 0;
		const room = await getCapacityRoom(userId, buff.type);
		const applied = Math.max(0, Math.min(units, room));
		const overflow = units - applied;
		result.applied = applied;
		result.overflow = overflow;

		if (overflow > 0) {
			if (options.deferBankCredit) {
				result.runas = Math.round(
					getOverflowRunasPerUnit(buff.type, options.valueByItem ? buff.originalName : null) *
						overflow
				);
			} else {
				const credit = await creditOverflowRunas(
					userId,
					buff.type,
					overflow,
					options.valueByItem ? buff.originalName : null,
					options.source || `fishing_cap_${buff.type}`
				);
				result.runas = credit.runas;
				result.balance = credit.balance;
			}
		}
		if (applied <= 0) return result;
		buff = { ...buff, value: applied };
	}

	await database.dbRun(
		dbName,
		`INSERT INTO fishing_buffs 
        (user_id, effect_type, is_debuff, value, min_value, max_value, remaining_uses, original_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			userId,
			buff.type,
			isDebuff ? 1 : 0,
			buff.value,
			buff.minValue,
			buff.maxValue,
			buff.remainingUses,
			buff.originalName
		]
	);
	return result;
}

async function updateBuffUses(buffId, remainingUses) {
	if (remainingUses <= 0) {
		await database.dbRun(dbName, "DELETE FROM fishing_buffs WHERE id = ?", [buffId]);
	} else {
		await database.dbRun(dbName, "UPDATE fishing_buffs SET remaining_uses = ? WHERE id = ?", [
			remainingUses,
			buffId
		]);
	}
}

async function addFishToInventory(userId, fish) {
	let isLocked = 0;
	try {
		// Match em JS com nome normalizado: regras antigas gravadas com markdown
		// (ex.: "*piracanjuba*") precisam travar o peixe pescado em seguida.
		const rules = await database.dbAll(
			dbName,
			`SELECT fish_name, weight FROM fishing_locked_rules 
			 WHERE (user_id = ? OR user_id = ?)`,
			[userId, String(userId).replace(/@.*$/, "")]
		);
		if (fishMatchesAnyLockRule(fish, rules)) isLocked = 1;
	} catch (_) {}

	const result = await database.dbRun(
		dbName,
		`INSERT INTO fishing_inventory 
        (user_id, name, weight, is_rare, timestamp, emoji, data_json, is_locked)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			userId,
			fish.name,
			fish.weight,
			fish.isRare ? 1 : 0,
			fish.timestamp,
			fish.emoji,
			JSON.stringify(fish),
			isLocked
		]
	);
	return result.lastID;
}

async function removeFishFromInventory(userId, fishDbId) {
	if (fishDbId) {
		await database.dbRun(dbName, "DELETE FROM fishing_inventory WHERE id = ?", [fishDbId]);
	} else {
		// Fallback if we don't have ID (should not happen in new logic, but for safety)
		// This is risky, so we better ensure we always have DB IDs.
		// For now, if no ID, we might delete the wrong fish if duplicates exist.
		// We will assume logic always reloads data so IDs are present.
	}
}

async function clearInventory(userId, keepRares = false) {
	// Peixes bloqueados nunca saem do inventário por limpeza (abandonar, vela acessa).
	const lockedFilter = "AND (is_locked = 0 OR is_locked IS NULL)";
	if (keepRares) {
		await database.dbRun(
			dbName,
			`DELETE FROM fishing_inventory WHERE user_id = ? AND (is_rare = 0 OR is_rare IS NULL) ${lockedFilter}`,
			[userId]
		);
	} else {
		await database.dbRun(
			dbName,
			`DELETE FROM fishing_inventory WHERE user_id = ? ${lockedFilter}`,
			[userId]
		);
	}
}

async function transferFish(fromUserId, toUserId, fishDbId) {
	const cleanFrom = String(fromUserId).replace(/\D/g, "") || String(fromUserId);
	const cleanTo = String(toUserId).replace(/\D/g, "") || String(toUserId);

	const fish = await database.dbGet(
		dbName,
		"SELECT * FROM fishing_inventory WHERE id = ? AND (user_id = ? OR user_id = ?)",
		[fishDbId, fromUserId, cleanFrom]
	);
	if (!fish) {
		return {
			success: false,
			reason: `Peixe ID ${fishDbId} não encontrado no inventário de ${fromUserId}`
		};
	}

	const fishWeight = Number(fish.weight) || 0;

	await database.dbRun(dbName, "UPDATE fishing_inventory SET user_id = ? WHERE id = ?", [
		cleanTo,
		fishDbId
	]);

	await database.dbRun(
		dbName,
		"UPDATE fishing_users SET inventory_weight = MAX(0, inventory_weight - ?) WHERE user_id = ? OR user_id = ?",
		[fishWeight, fromUserId, cleanFrom]
	);
	await database.dbRun(
		dbName,
		"UPDATE fishing_users SET inventory_weight = inventory_weight + ? WHERE user_id = ? OR user_id = ?",
		[fishWeight, toUserId, cleanTo]
	);

	return { success: true, fish };
}

function getAllFishingUserIds(userId) {
	const raw = String(userId || "").trim();
	const clean = raw.replace(/\D/g, "");
	const set = new Set();
	if (raw) set.add(raw);
	if (clean) {
		set.add(clean);
		set.add(`${clean}@c.us`);
		set.add(`${clean}:54@c.us`);
	}
	return Array.from(set);
}

/**
 * Verifica se o destinatário comporta receber os buffs informados sem ultrapassar os tetos
 * de inventário (INVENTORY_HARD_CAP) e iscas (BAITS_HARD_CAP). Usado pelo mercado antes de transferir:
 * itens de jogador para jogador não são convertidos em Runas (evita criar Runas do nada), então
 * a transferência é recusada se não houver espaço.
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
async function checkBuffTransferCapacity(toUserId, buffDbIds = []) {
	const ids = (buffDbIds || []).map((id) => Number(id)).filter(Boolean);
	if (ids.length === 0) return { ok: true };

	const placeholders = ids.map(() => "?").join(",");
	const rows = await database.dbAll(
		dbName,
		`SELECT effect_type, value FROM fishing_buffs WHERE id IN (${placeholders}) AND is_debuff = 0`,
		ids
	);

	const incoming = { inventory_slot: 0, max_baits: 0 };
	for (const r of rows || []) {
		if (r.effect_type in incoming) incoming[r.effect_type] += Number(r.value) || 0;
	}

	for (const [type, amount] of Object.entries(incoming)) {
		if (amount <= 0) continue;
		const room = await getCapacityRoom(toUserId, type);
		if (amount > room) {
			const label =
				type === "inventory_slot"
					? `inventário (máx. ${INVENTORY_HARD_CAP} slots)`
					: `iscas (máx. ${BAITS_HARD_CAP})`;
			return {
				ok: false,
				reason: `O destinatário não tem espaço para receber +${amount} de ${label}. Espaço restante: ${room}.`
			};
		}
	}
	return { ok: true };
}

async function transferBuff(fromUserId, toUserId, buffDbId, options = {}) {
	const cleanTo = String(toUserId).replace(/\D/g, "") || String(toUserId);
	const fromIds = getAllFishingUserIds(fromUserId);
	const placeholders = fromIds.map(() => "?").join(",");

	const buff = await database.dbGet(
		dbName,
		`SELECT * FROM fishing_buffs WHERE id = ? AND user_id IN (${placeholders})`,
		[buffDbId, ...fromIds]
	);
	if (!buff) {
		return {
			success: false,
			reason: `Buff ID ${buffDbId} não encontrado no inventário de ${fromUserId}`
		};
	}

	if (!options.skipCapCheck) {
		const capCheck = await checkBuffTransferCapacity(toUserId, [buffDbId]);
		if (!capCheck.ok) {
			return { success: false, reason: capCheck.reason };
		}
	}

	await database.dbRun(dbName, "UPDATE fishing_buffs SET user_id = ? WHERE id = ?", [
		cleanTo,
		buffDbId
	]);

	return { success: true, buff };
}

async function removeBuff(userId, buffDbId) {
	const userIds = getAllFishingUserIds(userId);
	const placeholders = userIds.map(() => "?").join(",");
	const res = await database.dbRun(
		dbName,
		`DELETE FROM fishing_buffs WHERE id = ? AND user_id IN (${placeholders})`,
		[buffDbId, ...userIds]
	);
	return { success: true, changes: res?.changes || 0 };
}

// --- LÓGICA DO JOGO ---

async function getMonthlyCatchCount(fishName) {
	const now = new Date();
	const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
	const row = await database.dbGet(
		dbName,
		"SELECT COUNT(*) as c FROM fishing_legendary_history WHERE fish_name = ? AND timestamp >= ?",
		[fishName, startOfMonth]
	);
	return row ? row.c : 0;
}

/**
 * Obtém peixe aleatório do array de peixes com escala de dificuldade
 */
async function getRandomFish(fishArray, isMultiCatch = false, userData = null) {
	// Verifica se o array tem peixes
	if (!fishArray || !Array.isArray(fishArray) || fishArray.length === 0) {
		const customVariables = await database.getCustomVariables();

		fishArray = customVariables.peixes;
	}

	const eventWeightMult = GameEventService.getMultiplier("pesca", "peso");
	const weightFactor = (DEFAULT_GLOBAL_FACTORS.weightFactor || 1.0) * eventWeightMult;

	// Se for pescaria múltipla, não permite peixes raros
	if (!isMultiCatch) {
		let rareBuffValue = 0;

		if (userData && userData.buffs) {
			const rareChanceBuff = userData.buffs.find(
				(b) => b.type === "rare_chance_boost" && b.remainingUses > 0
			);
			if (rareChanceBuff) {
				// We don't consume it here, handled in handleBuffDecrement
				rareBuffValue = rareChanceBuff.value;
			}
		}

		for (const rareFish of RARE_FISH) {
			let currentChance = rareFish.chance;

			if (rareBuffValue > 0) {
				currentChance += rareBuffValue;
			}

			// Aplica fator global e evento temporário
			// Fator global + ritmo do mês (reduzido até a reta final, original nos últimos 5 dias)
			currentChance *= getLegendaryChanceFactor();
			const eventLegendaryMult = GameEventService.getMultiplier("pesca", "lendario");
			currentChance *= eventLegendaryMult;

			const rng = Math.random();
			if (rng < currentChance) {
				// Potential Catch - Check Limits
				const caughtCount = await getMonthlyCatchCount(rareFish.name);
				if (caughtCount >= rareFish.monthlyLimit) {
					logger.debug(
						`[getRandomFish] Limit reached for ${rareFish.name} (${caughtCount}/${rareFish.monthlyLimit}). Skipped.`
					);
					continue;
				}

				logger.debug(
					`[getRandomFish] RARO CAPTURADO: ${rareFish.name} | Chance base ${rareFish.chance} | Buff ${rareBuffValue} | EventMult ${eventLegendaryMult} | RNG ${rng} < ${currentChance}`
				);

				const baseWeight = parseFloat(
					(Math.random() * (MAX_FISH_WEIGHT - MIN_FISH_WEIGHT) + MIN_FISH_WEIGHT).toFixed(2)
				);
				let totalWeight = baseWeight + rareFish.weightBonus;
				if (eventWeightMult !== 1.0) {
					totalWeight = parseFloat((totalWeight * eventWeightMult).toFixed(2));
				}

				return {
					name: rareFish.name,
					weight: totalWeight,
					timestamp: Date.now(),
					chance: currentChance,
					isRare: true,
					emoji: rareFish.emoji,
					description: rareFish.description,
					baseWeight,
					bonusWeight: rareFish.weightBonus
				};
			}
		}
	}

	// Peixe normal
	const fishIndex = Math.floor(Math.random() * fishArray.length);
	const fishName = fishArray[fishIndex];
	let weight;

	if (userData && userData.buffs) {
		const guaranteedWeightBuff = userData.buffs.find(
			(b) => b.type === "guaranteed_weight" && b.remainingUses > 0
		);
		if (guaranteedWeightBuff) {
			weight = parseFloat(
				(
					Math.random() * (guaranteedWeightBuff.maxValue - guaranteedWeightBuff.minValue) +
					guaranteedWeightBuff.minValue
				).toFixed(2)
			);
			// Decrement handled in handleBuffDecrement
			return {
				name: fishName,
				weight,
				timestamp: Date.now(),
				appliedModifiers: [guaranteedWeightBuff.originalName || "Sonar Portátil"]
			};
		}
	}

	if (Math.random() < 0.8) {
		// 80% de chance de pegar um peixe normal
		weight = parseFloat(
			(Math.random() * (DIFFICULTY_THRESHOLD - MIN_FISH_WEIGHT) + MIN_FISH_WEIGHT).toFixed(2)
		);
	} else {
		// 20% de chance de dificuldade progressiva
		const difficultyRange = MAX_FISH_WEIGHT - DIFFICULTY_THRESHOLD;
		const randomValue = Math.random();
		const exponent = 3;
		const difficultyFactor = 1 - Math.pow(randomValue, exponent);
		weight = parseFloat((DIFFICULTY_THRESHOLD + difficultyFactor * difficultyRange).toFixed(2));
	}

	// Apply Global Weight Factor
	if (weightFactor !== 1.0) {
		weight = parseFloat((weight * weightFactor).toFixed(2));
	}

	return {
		name: fishName,
		weight,
		timestamp: Date.now()
	};
}

/**
 * Verifica e regenera iscas para um jogador
 */
function regenerateBaits(userData) {
	const maxBaits = getMaxBaits(userData);

	if (userData.baits === undefined) {
		userData.baits = maxBaits;
		userData.lastBaitRegen = Date.now();
		return userData;
	}

	if (userData.baits >= maxBaits) {
		userData.lastBaitRegen = Date.now();
		return userData;
	}

	const now = Date.now();
	const lastRegen = userData.lastBaitRegen ?? now;
	const elapsedSeconds = Math.floor((now - lastRegen) / 1000);
	const regensCount = Math.floor(elapsedSeconds / BAIT_REGEN_TIME);

	if (regensCount > 0) {
		userData.baits = Math.min(userData.baits + regensCount, maxBaits);
		userData.lastBaitRegen = now - (elapsedSeconds % BAIT_REGEN_TIME) * 1000;
	}

	return userData;
}

/**
 * Adiciona (ou remove, se negativo) iscas de um jogador.
 * Ganhos respeitam o teto BAITS_HARD_CAP: o excedente é convertido em Runas (valor por isca do Pacote de Iscas),
 * a menos que options.convertOverflow === false (aí o excedente é apenas descartado).
 * @returns {Promise<{userId, userData, added:number, overflow:number, runas:number, balance:number|null}>}
 */
async function addBaits(userId, baitsNum, options = {}) {
	userId = `${userId}`.replace(/\D/g, "");
	//userId = userId.split("@")[0] + "@c.us";

	let userData = await getUserData(userId);
	const maxBaits = getMaxBaits(userData || {});

	if (!userData) {
		// Create basic user if not exists
		userData = {
			userId,
			name: "User",
			baits: maxBaits,
			lastBaitRegen: Date.now(),
			totalWeight: 0,
			inventoryWeight: 0,
			totalCatches: 0,
			totalBaitsUsed: 0,
			totalTrashCaught: 0,
			biggestFish: null
		};
	}

	const currentBaits = Number(userData.baits) || 0;
	let added = baitsNum;
	let overflow = 0;
	let runas = 0;
	let balance = null;

	if (baitsNum > 0) {
		const room = Math.max(0, BAITS_HARD_CAP - currentBaits);
		added = Math.min(baitsNum, room);
		overflow = baitsNum - added;
		if (overflow > 0 && options.convertOverflow !== false) {
			if (options.deferBankCredit) {
				runas = Math.round(
					getOverflowRunasPerUnit("extra_baits", options.itemName ?? null) * overflow
				);
			} else {
				const credit = await creditOverflowRunas(
					userId,
					"extra_baits",
					overflow,
					options.itemName ?? null,
					options.source ?? "fishing_cap_baits"
				);
				runas = credit.runas;
				balance = credit.balance;
			}
		}
	}

	userData.baits = Math.max(0, currentBaits + added);
	userData.lastBaitRegen = Date.now(); // Reset regeneration timer when modified manually? Or keep it? Keeping it simple.

	await saveUserData(userData);

	return { userId, userData, added, overflow, runas, balance };
}

async function addBaitsCmd(bot, message, args, group) {
	const chatId = message.group ?? message.author;
	try {
		if (!adminUtils.isSuperAdmin(message.author)) {
			return;
		}

		if (!args[0] || !args[1])
			return new ReturnMessage({ chatId, content: "❌ Uso: !psc-addBaits <@user|global> <qtd>" });

		const target = args[0];
		const baitsNum = parseInt(args[1]);

		if (isNaN(baitsNum)) return new ReturnMessage({ chatId, content: "❌ Quantidade inválida." });

		if (target.toLowerCase() === "global") {
			await database.dbRun(
				dbName,
				// Ganhos globais respeitam o teto de iscas (sem rebaixar quem já está acima dele)
				`UPDATE fishing_users SET baits = CASE
					WHEN ? > 0 THEN MAX(baits, MIN(baits + ?, ?))
					ELSE MAX(0, baits + ?)
				END, last_bait_regen = ?`,
				[baitsNum, baitsNum, BAITS_HARD_CAP, baitsNum, Date.now()]
			);
			return new ReturnMessage({
				chatId,
				content: `🎣 ${baitsNum} iscas adicionadas para TODOS os jogadores! _(teto de ${BAITS_HARD_CAP} iscas)_`,
				reaction: "🎣"
			});
		}

		const dados = await addBaits(target, baitsNum);

		if (!dados.userData) {
			return new ReturnMessage({
				chatId,
				content: `🐡 Erro: usuário não encontrado.`,
				reaction: "🐡"
			});
		} else {
			return new ReturnMessage({
				chatId,
				content:
					`🎣 Iscas de '${target}' ajustadas para ${dados.userData.baits}` +
					(dados.overflow > 0
						? ` (${dados.overflow} acima do teto de ${BAITS_HARD_CAP} convertidas em ${formatRunas(dados.runas)})`
						: ""),
				reaction: "🎣"
			});
		}
	} catch (e) {
		logger.error("Erro no addBaitsCmd", e);
		return new ReturnMessage({ chatId, content: "Erro interno." });
	}
}

function getNextBaitRegenTime(userData) {
	const maxBaits = getMaxBaits(userData);
	const now = Date.now();
	const lastRegen = userData.lastBaitRegen ?? now;
	const elapsedSeconds = Math.floor((now - lastRegen) / 1000);
	const secondsUntilNextBait = BAIT_REGEN_TIME - (elapsedSeconds % BAIT_REGEN_TIME);
	const missingBaits = maxBaits - userData.baits;
	const secondsUntilAllBaits = secondsUntilNextBait + (missingBaits - 1) * BAIT_REGEN_TIME;

	return {
		secondsUntilNextBait,
		secondsUntilAllBaits,
		nextBaitTime: new Date(now + secondsUntilNextBait * 1000),
		allBaitsTime: new Date(now + secondsUntilAllBaits * 1000)
	};
}

// Feedback #79: sufixo com o countdown da próxima isca para anexar ao saldo
// exibido nas respostas da ação (!pesca). A regen é lazy (1 isca/hora, só
// recalcula quando um comando de pesca roda) e sem o countdown o saldo baixo
// entre ticks parece travado ("minhas iscas não estão carregando").
function getBaitCountdownSuffix(userData) {
	const maxBaits = getMaxBaits(userData);
	if ((userData.baits ?? 0) >= maxBaits) return "";
	const regen = getNextBaitRegenTime(userData);
	const mins = Math.ceil(regen.secondsUntilNextBait / 60);
	return ` — ⏳ próxima em ${mins}min`;
}

function formatTimeString(seconds) {
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const remainingSeconds = seconds % 60;
	let timeString = "";
	if (hours > 0) timeString += `${hours}h `;
	if (minutes > 0 || hours > 0) timeString += `${minutes}m `;
	timeString += `${remainingSeconds}s`;
	return timeString;
}

function formatRemainingTime(totalSeconds) {
	if (totalSeconds <= 0) return "0min";
	const totalMinutes = Math.ceil(totalSeconds / 60);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours > 0 && minutes > 0) return `${hours}h ${minutes}min`;
	if (hours > 0) return `${hours}h`;
	return `${minutes}min`;
}

function getNetBaitSuggestion(userData) {
	const maxBaits = getMaxBaits(userData);
	const currentBaits = userData.baits ?? 0;
	if (currentBaits >= maxBaits) {
		return `> 💡 *Dica:* Suas iscas já estão no máximo (${currentBaits}/${maxBaits})! Você já pode usar a rede novamente assim que o cooldown terminar.`;
	}

	const regenInfo = getNextBaitRegenTime(userData);
	const targetDate = regenInfo.allBaitsTime;
	const now = new Date();
	const isTomorrow = targetDate.getDate() !== now.getDate();
	const horaFormatada = targetDate.toLocaleTimeString("pt-BR", {
		timeZone: "America/Sao_Paulo",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false
	});
	const diaPrefixo = isTomorrow ? "amanhã " : "";
	const tempoRestante = formatRemainingTime(regenInfo.secondsUntilAllBaits);

	return `> 💡 *Dica:* Melhor hora para usar a rede novamente: ${diaPrefixo}às ${horaFormatada} (faltam ${tempoRestante} para encher as ${maxBaits} iscas)`;
}

function getFishingCurrencyRange(item, rates = null) {
	if (!item) return { min: 1, max: 1 };
	const minRunas = Number(item.minRunasBase ?? 50);
	const maxRunas = Number(item.maxRunasBase ?? 500);
	if (item.effect === "waifu_zinthos") {
		const rateZ =
			Number(rates?.runasPerZinthos) > 0 ? Number(rates.runasPerZinthos) : BASE_RUNAS_PER_ZINTHOS;
		const range = convertRunasToCurrencyRange(minRunas, maxRunas, rateZ);
		const minVal = Math.max(1, Math.round(range.min * FISHING_ZINTHOS_MULTIPLIER));
		const maxVal = Math.max(minVal, Math.round(range.max * FISHING_ZINTHOS_MULTIPLIER));
		return { min: minVal, max: maxVal };
	}
	if (item.effect === "jardim_petalitas") {
		const rateJ =
			Number(rates?.runasPerJardimCoin) > 0
				? Number(rates.runasPerJardimCoin)
				: BASE_RUNAS_PER_JARDIM;
		return convertRunasToCurrencyRange(minRunas, maxRunas, rateJ);
	}
	return { min: Number(item.minValue || 1), max: Number(item.maxValue || 1) };
}

function checkRandomItem(rates = null) {
	const factors = DEFAULT_GLOBAL_FACTORS;

	if (Math.random() < 0.15 * factors.trashChance) {
		const trashIndex = Math.floor(Math.random() * TRASH_ITEMS.length);
		return { type: "trash", ...TRASH_ITEMS[trashIndex] };
	}

	for (const upgrade of UPGRADES) {
		if (Math.random() < upgrade.chance * factors.buffChance) {
			const itemData = { ...upgrade, type: "upgrade" };
			if (
				upgrade.effect === "extra_baits" ||
				upgrade.effect === "next_fish_bonus" ||
				upgrade.effect === "slots_coins" ||
				upgrade.effect === "bank_runas"
			) {
				itemData.value =
					Math.floor(Math.random() * (upgrade.maxValue - upgrade.minValue + 1)) + upgrade.minValue;
			} else if (upgrade.effect === "waifu_zinthos" || upgrade.effect === "jardim_petalitas") {
				const range = getFishingCurrencyRange(upgrade, rates);
				itemData.minValue = range.min;
				itemData.maxValue = range.max;
				itemData.value = Math.floor(Math.random() * (range.max - range.min + 1)) + range.min;
			}
			return itemData;
		}
	}

	for (const downgrade of DOWNGRADES) {
		if (Math.random() < downgrade.chance * factors.debuffChance) {
			const itemData = { ...downgrade, type: "downgrade" };
			if (downgrade.effect === "remove_baits") {
				itemData.value =
					Math.floor(Math.random() * (downgrade.maxValue - downgrade.minValue + 1)) +
					downgrade.minValue;
			}
			return itemData;
		}
	}
	return null;
}

async function applyItemEffect(userData, item) {
	let effectMessage = "";
	// Note: Buffs/Debuffs are added to DB here

	switch (item.type) {
		case "trash":
			const baitOnTrashDebuff = userData.debuffs.find(
				(d) => d.type === "bait_on_trash" && d.remainingUses > 0
			);
			const baitOnTrashBuff = userData.buffs.find(
				(b) => b.type === "bait_on_trash" && b.remainingUses > 0
			);
			const trashProtector = baitOnTrashDebuff ?? baitOnTrashBuff;

			if (trashProtector) {
				// Decrement handled in handleBuffDecrement
				effectMessage = `\n\n${item.emoji} Você pescou um(a) ${item.name}, mas seu ${trashProtector.originalName ?? "Anzol"} te salvou de perder a isca!`;
			} else {
				effectMessage = `\n\n${item.emoji} Você pescou um(a) ${item.name}. Que pena!`;
			}
			break;

		case "upgrade":
			switch (item.effect) {
				case "weight_boost":
				case "next_fish_bonus":
				case "double_catch":
				case "rare_chance_boost":
				case "cooldown_reduction":
				case "guaranteed_weight":
				case "bait_on_trash":
					const buff = {
						type: item.effect,
						value: item.value,
						minValue: item.minValue,
						maxValue: item.maxValue,
						remainingUses: item.duration || 1,
						originalName: item.name
					};
					await addBuff(userData.userId, buff, false);
					effectMessage = `\n\n${item.emoji} Você encontrou um ${item.name}! ${item.description}`;
					break;
				case "extra_baits": {
					const currentBaits = Number(userData.baits) || 0;
					const room = Math.max(0, BAITS_HARD_CAP - currentBaits);
					const added = Math.min(item.value, room);
					const overflow = item.value - added;
					userData.baits = currentBaits + added;
					effectMessage = `\n\n${item.emoji} Você encontrou um ${item.name}! +${added} iscas adicionadas (${userData.baits}/${getMaxBaits(userData)}).`;
					if (overflow > 0) {
						const credit = await creditOverflowRunas(
							userData.userId,
							item.effect,
							overflow,
							item.name,
							"fishing_cap_extra_baits"
						);
						item.convertedRunas = (item.convertedRunas || 0) + credit.runas;
						effectMessage += `\n> 💱 Você já está no teto de ${BAITS_HARD_CAP} iscas: ${overflow} isca(s) virou(aram) *${formatRunas(credit.runas)}* no RavenaBank!`;
					}
					break;
				}
				case "slots_coins": {
					const slotsData = await require("./SlotsGame").addCoins(
						userData.userId,
						item.value,
						true
					);
					const saldoInfo =
						slotsData && slotsData.coins !== undefined ? ` (Saldo: ${slotsData.coins})` : "";
					effectMessage = `\n\n${item.emoji} Você encontrou uma ${item.name}! +${item.value} moedinhas adicionadas ao seu saldo do !slots.${saldoInfo}`;
					break;
				}
				case "bank_runas": {
					try {
						const BankService = require("../services/BankService");
						const bankData = await BankService.creditRunas(userData.userId, item.value, {
							source: "fishing_carteira_furada"
						});
						item.awardedAmount = item.value;
						item.awardedUnit = "ᚱ";
						const saldoInfo =
							bankData && bankData.runas !== undefined
								? ` (Saldo: ${bankData.runas.toLocaleString("pt-BR")} ᚱ)`
								: "";
						effectMessage = `\n\n${item.emoji} Você encontrou uma ${item.name}! +${item.value} Runas creditadas no seu RavenaBank!${saldoInfo}`;
					} catch (bankErr) {
						logger.error(
							`[FishingGame] Falha ao creditar runas de Carteira Furada: ${bankErr.message}`
						);
						effectMessage = `\n\n${item.emoji} Você encontrou uma ${item.name}! +${item.value} Runas no RavenaBank!`;
					}
					break;
				}
				case "waifu_zinthos": {
					try {
						const WaifuCommands = require("./WaifuCommands");
						if (typeof WaifuCommands.grantZinthos === "function") {
							await WaifuCommands.grantZinthos(userData.userId, item.value, {
								source: "FISHING_PRIZE"
							});
						}
						item.awardedAmount = item.value;
						item.awardedUnit = "Zinthos";
						telemetry.setAttrs({ "ravena.pesca.zinthos_won": item.value });
						effectMessage = `\n\n${item.emoji} Você encontrou uma ${item.name}! +${item.value.toLocaleString("pt-BR")} Zinthos creditados no Waifuletes!`;
					} catch (zErr) {
						logger.error(
							`[FishingGame] Falha ao creditar Zinthos de ${item.name}: ${zErr.message}`
						);
						effectMessage = `\n\n${item.emoji} Você encontrou uma ${item.name}! (+${item.value.toLocaleString("pt-BR")} Zinthos — falha temporária no crédito)`;
					}
					break;
				}
				case "waifu_shop_item": {
					try {
						const WaifuCommands = require("./WaifuCommands");
						let granted = null;
						if (typeof WaifuCommands.grantRandomShopItem === "function") {
							granted = await WaifuCommands.grantRandomShopItem(userData.userId, item.shopPool, {
								source: "fishing_prize",
								userName: userData.name || "Jogador",
								convertOverflowToZinthos: true
							});
						}
						if (granted && granted.convertedZinthos > 0) {
							item.awardedItemName = granted.itemName;
							item.awardedAmount = granted.convertedZinthos;
							item.awardedUnit = "Zinthos (limite inv.)";
							telemetry.setAttrs({
								"ravena.pesca.waifu_shop_item_won": granted.itemId,
								"ravena.pesca.waifu_shop_overflow_zinthos": granted.convertedZinthos
							});
							effectMessage = `\n\n${item.emoji} Você pescou *${granted.itemName}* do Waifuletes, mas seu inventário atingiu o limite${granted.maxOwned ? ` (${granted.maxOwned})` : ""}! Convertido em *+${granted.convertedZinthos.toLocaleString("pt-BR")} 💜 Zinthos* (50% do preço oficial)!`;
						} else if (granted && granted.granted > 0) {
							item.awardedItemName = granted.itemName;
							telemetry.setAttrs({ "ravena.pesca.waifu_shop_item_won": granted.itemId });
							effectMessage = `\n\n${item.emoji} Você pescou um prêmio raro do Waifuletes: *${granted.itemName}*! _(Adicionado ao seu inventário — use \`!mu-inventario\` ou \`!mu-adm\`)_`;
						} else if (granted && granted.alreadyOwnedAll) {
							effectMessage = `\n\n${item.emoji} Você encontrou um *${item.name}*, mas já possui todos os modelos desta categoria no Waifuletes!`;
						} else {
							effectMessage = `\n\n${item.emoji} Você encontrou um *${item.name}* do Waifuletes!`;
						}
					} catch (shopErr) {
						logger.error(
							`[FishingGame] Falha ao creditar item da Loja Waifuletes (${item.shopPool}): ${shopErr.message}`
						);
						effectMessage = `\n\n${item.emoji} Você encontrou *${item.name}* do Waifuletes! _(falha temporária na entrega)_`;
					}
					break;
				}
				case "jardim_petalitas": {
					let amount = item.value;
					const farmFortuneMult = GameEventService.getMultiplier("fazenda", "fortuna");
					if (farmFortuneMult > 1 && amount > 0) {
						amount = Math.max(1, Math.round(amount * farmFortuneMult));
						item.value = amount;
					}
					try {
						const ShadowGardenClient = require("../services/ShadowGardenClient");
						const jardimClient = new ShadowGardenClient();
						await jardimClient.adminGive(userData.userId, {
							coins: amount,
							reason: "fishing_prize"
						});
						item.awardedAmount = amount;
						item.awardedUnit = "Petalitas";
						telemetry.setAttrs({ "ravena.pesca.petalitas_won": amount });
						effectMessage = `\n\n${item.emoji} Você encontrou um ${item.name}! +${amount.toLocaleString("pt-BR")} Petalitas creditadas no Jardim das Sombras!`;
					} catch (jErr) {
						logger.error(
							`[FishingGame] Falha ao creditar Petalitas de ${item.name}: ${jErr.message}`
						);
						effectMessage = `\n\n${item.emoji} Você encontrou um ${item.name}! (+${amount.toLocaleString("pt-BR")} Petalitas — falha temporária no crédito)`;
					}
					break;
				}
				case "fishing_net": {
					if (!userData.buffs) userData.buffs = [];
					const existingNet = userData.buffs.find((b) => b.type === "fishing_net");
					if (existingNet) {
						existingNet.remainingUses = (existingNet.remainingUses || 0) + 1;
						if (existingNet.dbId) {
							await updateBuffUses(existingNet.dbId, existingNet.remainingUses);
						}
					} else {
						const netBuff = {
							type: item.effect,
							value: item.value,
							minValue: item.minValue,
							maxValue: item.maxValue,
							remainingUses: 1,
							originalName: item.name
						};
						await addBuff(userData.userId, netBuff, false);
						userData.buffs.push(netBuff);
					}
					effectMessage = `\n\n${item.emoji} Você encontrou uma ${item.name}! ${item.description}`;
					break;
				}
				case "inventory_slot":
				case "max_baits": {
					if (!userData.buffs) userData.buffs = [];
					const isSlot = item.effect === "inventory_slot";
					const buff = {
						type: item.effect,
						value: item.value,
						remainingUses: 999999,
						originalName: item.name,
						minValue: 0,
						maxValue: 0
					};
					const grant = await addBuff(userData.userId, buff, false, { valueByItem: true });
					if (grant.applied > 0) {
						userData.buffs.push({ ...buff, value: grant.applied });
						effectMessage = isSlot
							? `\n\n${item.emoji} Você equipou ${item.name}! Espaço extra: +${grant.applied}`
							: `\n\n${item.emoji} Você equipou ${item.name}! Limite de iscas aumentado: +${grant.applied}`;
					} else {
						effectMessage = `\n\n${item.emoji} Você encontrou um(a) ${item.name}!`;
					}
					if (grant.overflow > 0) {
						item.convertedRunas = (item.convertedRunas || 0) + grant.runas;
						const capLabel = isSlot
							? `${INVENTORY_HARD_CAP} slots de inventário`
							: `${BAITS_HARD_CAP} iscas de limite`;
						effectMessage += `\n> 💱 Você já está no teto de ${capLabel}: o item foi convertido em *${formatRunas(grant.runas)}* no RavenaBank!`;
					}
					break;
				}
			}
			break;

		case "downgrade":
			switch (item.effect) {
				case "weight_loss":
					await addBuff(
						userData.userId,
						{
							type: item.effect,
							value: item.value,
							remainingUses: item.duration,
							originalName: item.name
						},
						true
					);
					effectMessage = `\n\n${item.emoji} 𝕍𝕠𝕔ê 𝕡𝕖𝕤𝕔𝕠𝕦 𝕦𝕞𝕒... 🕯️𝕍𝔼𝕃𝔸 𝔸ℂ𝔼𝕊𝔸?! 😱 𝒪𝒷𝓇𝒶 𝒹𝑜 𝒸𝒶𝓅𝒾𝓇𝑜𝓉𝑜! 🔥👹🩸`;
					break;
				case "clear_inventory": {
					await clearInventory(userData.userId, true);
					const keptRares = (userData.fishes || []).filter((f) => f.isRare || f.isLocked);
					const lostFishes = (userData.fishes || []).filter((f) => !f.isRare && !f.isLocked);
					const lostWeight = lostFishes.reduce(
						(sum, f) => sum + (f.weight <= 35000 ? f.weight : 0),
						0
					);
					userData.fishes = keptRares;
					userData.totalWeight = Math.max(0, (userData.totalWeight || 0) - lostWeight);
					userData.inventoryWeight = keptRares.reduce(
						(sum, f) => sum + (f.weight <= 35000 ? f.weight : 0),
						0
					);
					const hasKeptRares = keptRares.some((f) => f.isRare);
					const rareNote = hasKeptRares ? " Seus peixes raros sobreviveram à explosão! 🛡️" : "";
					const lockedNote = keptRares.some((f) => f.isLocked && !f.isRare)
						? " Peixes bloqueados 🔒 ficaram intactos."
						: "";
					effectMessage = `\n\n${item.emoji} OH NÃO! Você encontrou uma ${item.name}! Seus peixes comuns foram destruídos!${rareNote}${lockedNote}`;
					break;
				}
				case "remove_baits":
					const baitsLost = Math.min(userData.baits, item.value);
					userData.baits -= baitsLost;
					effectMessage = `\n\n${item.emoji} Uma ${item.name} apareceu e comeu ${baitsLost} de suas iscas! (${userData.baits}/${getMaxBaits(userData)} iscas restantes).`;
					break;
				case "bait_on_trash":
				case "longer_cooldown":
					await addBuff(
						userData.userId,
						{
							type: item.effect,
							value: item.value,
							remainingUses: item.duration,
							originalName: item.name
						},
						true
					);
					const msg =
						item.effect === "longer_cooldown"
							? "Aumenta o tempo de espera."
							: "Proteção contra lixo (estranhamente).";
					effectMessage = `\n\n${item.emoji} Você pescou um ${item.name}! ${msg}`;
					break;
				case "lose_smallest_fish": {
					const candidates = [];
					for (let i = 0; i < (userData.fishes || []).length; i++) {
						if (!userData.fishes[i].isRare && !userData.fishes[i].isLocked) {
							candidates.push({ index: i, fish: userData.fishes[i] });
						}
					}

					if (candidates.length > 0) {
						candidates.sort((a, b) => a.fish.weight - b.fish.weight);

						const poolSize = Math.min(3, candidates.length);
						const randomIndex = Math.floor(Math.random() * poolSize);
						const chosenCandidate = candidates[randomIndex];

						const removedFish = chosenCandidate.fish;
						if (removedFish.dbId) {
							await removeFishFromInventory(userData.userId, removedFish.dbId);
						}
						userData.fishes.splice(chosenCandidate.index, 1);
						if (removedFish.weight <= 35000) userData.inventoryWeight -= removedFish.weight;
						effectMessage = `\n\n${item.emoji} Uma ${item.name} levou seu ${removedFish.name} embora!`;
					} else {
						effectMessage = `\n\n${item.emoji} Uma ${item.name} revirou suas coisas, mas não havia peixes comuns para levar.`;
					}
					break;
				}
				case "lose_recent_fish":
					// Handled in main loop
					effectMessage = `\n\n${item.emoji} Maldito ${item.name}! Ele roubou o peixe que você acabou de pegar!`;
					break;
			}
			break;
	}

	return { userData, effectMessage };
}

function toDemonic(text) {
	return text
		.split("")
		.map((c) => c)
		.join("");
}

async function applyBuffs(userData, fish) {
	if (
		(!userData.buffs || userData.buffs.length === 0) &&
		(!userData.debuffs || userData.debuffs.length === 0)
	) {
		return {
			fish,
			buffs: [],
			debuffs: [],
			appliedModifiers: fish.appliedModifiers || []
		};
	}

	const modifiedFish = { ...fish };
	const buffMessages = [];
	const appliedModifiers = [...(fish.appliedModifiers || [])];

	// 1. Aplica buffs (modelo aditivo para evitar multiplicação exponencial descontrolada)
	if (userData.buffs) {
		let totalFlatBonus = 0;
		let flatBonusCount = 0;
		let totalWeightBoost = 0;
		const activeWeightBuffs = [];

		for (const buff of userData.buffs) {
			if (buff.remainingUses <= 0) continue;
			switch (buff.type) {
				case "weight_boost": {
					totalWeightBoost += buff.value;
					const buffName = buff.originalName || "Buff de Peso";
					appliedModifiers.push(buffName);
					activeWeightBuffs.push({
						name: buffName,
						value: buff.value
					});
					break;
				}
				case "next_fish_bonus": {
					totalFlatBonus += buff.value;
					flatBonusCount += 1;
					const buffName = buff.originalName || "Minhocão";
					appliedModifiers.push(buffName);
					break;
				}
			}
		}

		if (totalFlatBonus > 0) {
			const beforeBonus = modifiedFish.weight;
			modifiedFish.weight += totalFlatBonus;
			modifiedFish.weight = parseFloat(modifiedFish.weight.toFixed(2));
			const countSuffix = flatBonusCount > 1 ? ` (${flatBonusCount}x)` : "";
			buffMessages.push(
				`🎯 Buff do Minhocão${countSuffix}: +${totalFlatBonus}kg (${beforeBonus}kg → ${modifiedFish.weight}kg)`
			);
		}

		if (totalWeightBoost > 0) {
			const originalWeight = modifiedFish.weight;
			modifiedFish.weight *= 1 + totalWeightBoost;
			modifiedFish.weight = parseFloat(modifiedFish.weight.toFixed(2));

			const grouped = new Map();
			for (const b of activeWeightBuffs) {
				const existing = grouped.get(b.name);
				if (existing) {
					existing.count += 1;
					existing.totalValue += b.value;
				} else {
					grouped.set(b.name, { count: 1, totalValue: b.value });
				}
			}

			if (grouped.size === 1) {
				const [buffName, info] = grouped.entries().next().value;
				const countSuffix = info.count > 1 ? ` (${info.count}x)` : "";
				buffMessages.push(
					`🎯 Buff do ${buffName}${countSuffix}: +${Math.round(totalWeightBoost * 100)}% de peso (${originalWeight}kg → ${modifiedFish.weight}kg)`
				);
			} else {
				const breakdown = Array.from(grouped.entries()).map(([buffName, info]) => {
					const refItem = UPGRADES.find((u) => u.name === buffName);
					const icon = refItem?.emoji ? `${refItem.emoji} ` : "";
					const countPrefix = info.count > 1 ? `${info.count}x ` : "";
					return `${icon}${countPrefix}${buffName} (+${Math.round(info.totalValue * 100)}%)`;
				});
				buffMessages.push(
					`🎯 Buffs de Peso somados (+${Math.round(totalWeightBoost * 100)}%): ${originalWeight}kg → ${modifiedFish.weight}kg\n> 🎯 Ativos: ${breakdown.join(", ")}`
				);
			}
		}
	}

	// 2. Aplica debuffs (modelo aditivo, limitado a 90% de redução)
	if (userData.debuffs) {
		let totalWeightLoss = 0;
		for (const debuff of userData.debuffs) {
			if (debuff.remainingUses <= 0) continue;
			switch (debuff.type) {
				case "weight_loss": {
					totalWeightLoss += Math.abs(debuff.value);
					const debuffName = debuff.originalName || "Debuff de Peso";
					appliedModifiers.push(debuffName);
					break;
				}
			}
		}

		if (totalWeightLoss > 0) {
			const originalWeightDebuff = modifiedFish.weight;
			const effectiveLoss = Math.min(0.9, totalWeightLoss);
			modifiedFish.weight *= 1 - effectiveLoss;
			modifiedFish.weight = parseFloat(Math.max(0.01, modifiedFish.weight).toFixed(2));
			modifiedFish.name = toDemonic(modifiedFish.name);
			buffMessages.push(
				`⬇️ Peixe magro... -${Math.round(effectiveLoss * 100)}% (${originalWeightDebuff}kg → ${modifiedFish.weight}kg)`
			);
		}
	}

	// Agrupa e conta modificadores aplicados (ex: 32x Chapéu de Pescador, 5x Carretel)
	const modifierCounts = new Map();
	for (const mod of appliedModifiers) {
		modifierCounts.set(mod, (modifierCounts.get(mod) || 0) + 1);
	}
	const formattedModifiers = Array.from(modifierCounts.entries()).map(([mod, count]) =>
		count > 1 ? `${count}x ${mod}` : mod
	);
	modifiedFish.appliedModifiers = formattedModifiers;

	return { fish: modifiedFish, buffMessages, appliedModifiers: formattedModifiers };
}

function getCurrentDateTime() {
	const now = new Date();

	// options define the format requirements
	const options = {
		day: "2-digit",
		month: "2-digit",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false // Ensures 24-hour format
	};

	return new Intl.DateTimeFormat("en-GB", options).format(now).replace(",", "");
}

let fontRegistered = false;
function registerCustomFont() {
	if (fontRegistered) return;
	const fontPath = path.join(database.databasePath, "fonts", "FishingFont.ttf");
	try {
		if (fsSync.existsSync(fontPath)) {
			registerFont(fontPath, { family: "FishingFont" });
			fontRegistered = true;
		}
	} catch (err) {
		logger.error("Erro ao registrar fonte para peixe raro:", err);
	}
}

async function drawTextOnRareFishImage(mediaContent, fishName, fishWeight, dateString) {
	try {
		if (!mediaContent || !mediaContent.data) {
			return mediaContent;
		}

		registerCustomFont();

		const imgBuffer = Buffer.from(mediaContent.data, "base64");
		const img = await loadImage(imgBuffer);
		const width = img.width;
		const height = img.height;

		const canvas = createCanvas(width, height);
		const ctx = canvas.getContext("2d");

		ctx.drawImage(img, 0, 0);

		const line1 = `${fishName}, ${fishWeight.toFixed(2)}kg`;
		const line2 = dateString;

		const fontSize = Math.floor(width * 0.065);
		const strokeWidth = Math.floor(width * 0.01);

		const fontFamily = fontRegistered ? "FishingFont" : "Impact";
		ctx.font = `bold ${fontSize}px ${fontFamily}`;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";

		ctx.strokeStyle = "black";
		ctx.lineWidth = strokeWidth;
		ctx.lineJoin = "round";
		ctx.fillStyle = "white";

		const y1 = Math.floor(height * 0.88);
		const y2 = Math.floor(height * 0.94);

		ctx.strokeText(line1, width / 2, y1);
		ctx.fillText(line1, width / 2, y1);

		ctx.strokeText(line2, width / 2, y2);
		ctx.fillText(line2, width / 2, y2);

		const outputBuffer = canvas.toBuffer("image/jpeg", { quality: 0.9 });

		mediaContent.data = outputBuffer.toString("base64");
		mediaContent.size = outputBuffer.length;
		delete mediaContent.url;
		mediaContent.source = "base64";
		return mediaContent;
	} catch (error) {
		logger.error("Erro ao desenhar texto na imagem do peixe raro:", error);
		return mediaContent;
	}
}

async function generateRareFishImage(
	bot,
	userName,
	fishName,
	fishWeight = 10000,
	fishDescription = "",
	userId = null,
	message = null
) {
	try {
		const dateString = getCurrentDateTime();

		let profileMedia = null;
		let respostaLLM = null;
		try {
			let targetJid = null;
			if (message) {
				targetJid = message.authorAlt || message.author || message.sender || message.from;
			}
			if (!targetJid && userId) {
				targetJid = userId;
			}

			if (targetJid && typeof targetJid === "object") {
				targetJid =
					targetJid._serialized ||
					targetJid.id?._serialized ||
					targetJid.id ||
					targetJid.user ||
					String(targetJid);
			}

			if (targetJid && bot) {
				profileMedia = await ProfilePictureHelper.fetchUserProfilePictureMedia(bot, targetJid);
				if (profileMedia && profileMedia.data) {
					const llmService = LLMService.getInstance();
					const completionOptions = {
						prompt:
							"Descreva de forma concisa e objetiva as características físicas e visuais da pessoa ou personagem nesta foto de perfil (gênero aparente, traços faciais, estilo e cor do cabelo, tom de pele, roupas e acessórios) para ser usada em um prompt de geração de imagem. Seja breve e direto.",
						systemContext:
							"Você é um assistente especializado em descrever características físicas de pessoas em avatares para prompts de geração de imagem.",
						image: profileMedia.data,
						priority: 5,
						timeout: 30000
					};
					const response = await llmService.getCompletion(completionOptions);
					if (response && typeof response === "string" && response.trim().length > 0) {
						respostaLLM = response.trim();
					}
				}
			}
		} catch (errorLLM) {
			logger.warn(
				"Não foi possível obter a descrição da foto de perfil via LLM:",
				errorLLM.message || errorLLM
			);
		}

		let promptDescricaoPescador = "";
		if (respostaLLM) {
			promptDescricaoPescador = `\nDescrição Física do Pescador: ${respostaLLM}\n`;
		}

		const prompt = `Amateur photo with cybershot style framing, a bit blurry, dirty lens:
Person named '${userName}' fishing an epically rare monstrous creature (fantasy) fish known as "${fishName}", ${fishDescription}${promptDescricaoPescador}

Sweat and tears, joy
Epic scenario, huge boats, creature captured mythical, fantastic, water splashing
Dynamic, action-ready close-up composition, medium depth-of-field, hyper-detailed photorealistic-anime hybrid style, epic survival and exploration atmosphere.`;

		const mockMessage = {
			author: "SYSTEM",
			authorName: "Sistema",
			content: prompt,
			origin: {
				getQuotedMessage: () => Promise.resolve(null),
				react: async () => {}
			}
		};

		if (!bonsaiModule || !bonsaiModule.generateImage) return null;

		const result = await bonsaiModule.generateImage(
			bot,
			mockMessage,
			prompt,
			{ filters: { nsfw: false } },
			true,
			{ skipNSFW: true, isProgrammatic: true }
		);

		// generateImage devolve ReturnMessage único ou array [mídia, texto]
		// quando a legenda passa de 1000 chars (imageReturnMessages).
		let mediaMsg = null;
		if (Array.isArray(result)) {
			mediaMsg = result.find((m) => m.content && m.content.mimetype) || null;
		} else if (result && result.content && result.content.mimetype) {
			mediaMsg = result;
		}
		if (!mediaMsg) return null;

		let processedResultMedia = mediaMsg.content;
		try {
			processedResultMedia = await drawTextOnRareFishImage(
				mediaMsg.content,
				fishName,
				fishWeight,
				dateString
			);
		} catch (drawError) {
			logger.error("Erro ao desenhar texto no peixe raro, retornando original:", drawError);
		}

		return {
			image: processedResultMedia,
			profileMedia,
			respostaLLM
		};
	} catch (error) {
		logger.error("Erro ao gerar imagem para peixe raro:", error);
		return null;
	}
}

function hasDoubleCatchBuff(userData) {
	return (
		userData.buffs &&
		userData.buffs.some((buff) => buff.type === "double_catch" && buff.remainingUses > 0)
	);
}

async function consumeDoubleCatchBuff(userData) {
	if (userData.buffs) {
		const buff = userData.buffs.find((b) => b.type === "double_catch" && b.remainingUses > 0);
		if (buff) {
			buff.remainingUses--;
			await updateBuffUses(buff.dbId, buff.remainingUses);
		}
	}
	return userData;
}

function getMaxInventory(userData) {
	let limit = MAX_FISH_PER_USER;
	if (userData.buffs) {
		userData.buffs.forEach((b) => {
			if (b.type === "inventory_slot" && b.remainingUses > 0) {
				limit += b.value;
			}
		});
	}
	return Math.min(limit, INVENTORY_HARD_CAP);
}

function getMaxBaits(userData) {
	let limit = MAX_BAITS;
	if (userData.buffs) {
		userData.buffs.forEach((b) => {
			if (b.type === "max_baits" && b.remainingUses > 0) {
				limit += b.value;
			}
		});
	}
	return Math.min(limit, BAITS_HARD_CAP);
}

async function handleBuffDecrement(userData, context) {
	const { caughtFish, caughtTrash, isRare, isFirstCatchOfCommand } = context;
	const buffsToUpdate = [];

	const processList = (list) => {
		if (!list) return;
		for (const buff of list) {
			if (buff.remainingUses <= 0) continue;
			let shouldDecrement = false;

			switch (buff.type) {
				// Per Attempt (applies whether fish, trash, or nothing)
				case "rare_chance_boost":
					shouldDecrement = true;
					break;
				case "cooldown_reduction":
				case "longer_cooldown":
					if (isFirstCatchOfCommand) shouldDecrement = true;
					break;

				// Per Fish Caught
				case "weight_boost":
				case "weight_loss":
				case "next_fish_bonus":
					if (caughtFish) shouldDecrement = true;
					break;

				// Per Normal Fish
				case "guaranteed_weight":
					if (caughtFish && !isRare) shouldDecrement = true;
					break;

				// On Trash
				case "bait_on_trash":
					if (caughtTrash) shouldDecrement = true;
					break;
			}

			if (shouldDecrement) {
				buff.remainingUses--;
				buffsToUpdate.push(buff);
			}
		}
	};

	processList(userData.buffs);
	processList(userData.debuffs);

	for (const buff of buffsToUpdate) {
		if (buff.dbId) await updateBuffUses(buff.dbId, buff.remainingUses);
	}
}

/**
 * Pescar um peixe
 */
async function fishCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		const userId = message.author;
		const userName =
			message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Pescador";
		const groupId = message.group;
		const mentionPessoa = Array.isArray(message.mentions)
			? [...message.mentions]
			: Array.isArray(message.origin?.mentionedIds)
				? [...message.origin.mentionedIds]
				: [];

		try {
			const ShadowGardenBonusService = require("../services/ShadowGardenBonusService");
			await ShadowGardenBonusService.syncUserBonuses(userId);
		} catch (syncErr) {
			logger.debug(`[fishCommand] Falha ao sincronizar bônus da fazenda: ${syncErr.message}`);
		}

		let userData = await getUserData(userId);

		if (!userData) {
			userData = {
				userId,
				name: userName,
				fishes: [],
				totalWeight: 0,
				inventoryWeight: 0,
				biggestFish: null,
				totalCatches: 0,
				totalBaitsUsed: 0,
				totalTrashCaught: 0,
				baits: MAX_BAITS,
				lastBaitRegen: Date.now(),
				buffs: [],
				debuffs: []
			};
			await saveUserData(userData);
		} else {
			userData.name = userName;
		}

		userData = regenerateBaits(userData);

		// Cooldown logic
		const now = Math.floor(Date.now() / 1000);
		let currentCooldown = FISHING_COOLDOWN;

		if (userData.buffs) {
			const cooldownBuff = userData.buffs.find(
				(b) => b.type === "cooldown_reduction" && b.remainingUses > 0
			);
			if (cooldownBuff) {
				currentCooldown *= 1 - cooldownBuff.value;
			}
		}
		if (userData.debuffs) {
			const cooldownDebuff = userData.debuffs.find(
				(d) => d.type === "longer_cooldown" && d.remainingUses > 0
			);
			if (cooldownDebuff) {
				currentCooldown *= cooldownDebuff.value;
			}
		}

		if (fishingCooldowns[userId] && now < fishingCooldowns[userId]) {
			try {
				setTimeout(
					(mo) => {
						mo.react("😴");
					},
					2000,
					message.origin
				);
			} catch (e) {}
			return null;
		}

		if (userData.baits <= 0) {
			try {
				setTimeout(
					(mo) => {
						mo.react("🍥");
					},
					3000,
					message.origin
				);
			} catch (e) {}
			return null;
		}

		// Obter peixes
		let fishArray = ["Lambari", "Tilápia"];
		try {
			const customVariables = await database.getCustomVariables();
			fishArray = customVariables.peixes;
		} catch (error) {}

		const catchCount = hasDoubleCatchBuff(userData) ? 2 : 1;
		if (catchCount === 2) await consumeDoubleCatchBuff(userData);

		const caughtFishes = [];
		let effectMessage = "";
		let randomItem = null;
		let trashProtected = false;

		for (let i = 0; i < catchCount; i++) {
			// Step 1: Check for Rare Fish immediately (rare fish overrides items)
			// We peek at the potential fish type first.
			const rareCheckFish = await getRandomFish(fishArray, false, userData);

			let modifiedFish = null;
			let isTrash = false;

			if (rareCheckFish.isRare) {
				// It's a rare fish! No items, just catch it.
				modifiedFish = rareCheckFish;
			} else {
				// Not rare. Check for random items first.
				// Only check for items on the first catch of a multi-catch (or always? Original logic was i===0)
				if (i === 0) {
					const BankService = require("../services/BankService");
					const rewardRates = await BankService.getCurrentRatesSafe();
					randomItem = checkRandomItem(rewardRates);

					if (randomItem) {
						const itemResult = await applyItemEffect(userData, randomItem);
						userData = itemResult.userData;
						effectMessage += itemResult.effectMessage;

						if (randomItem.type === "trash") {
							userData.totalTrashCaught = (userData.totalTrashCaught ?? 0) + 1;
							isTrash = true;
							// Don't catch any fish this iteration
						} else if (randomItem.effect === "lose_recent_fish") {
							// This effect steals the "recent" fish.
							// Handled: catch nothing.
						}
					}
				}

				if (!isTrash) {
					// Generate the normal fish if it wasn't trash
					// (If we already generated a rare fish, we wouldn't be in this else block)
					modifiedFish = rareCheckFish; // It was a normal fish
				}
			}

			// If we have a fish to process (and it wasn't trash)
			if (modifiedFish && !isTrash) {
				const buffResult = await applyBuffs(userData, modifiedFish);
				modifiedFish = buffResult.fish;

				if (buffResult.buffMessages?.length > 0)
					effectMessage += `\n${buffResult.buffMessages.join("\n")}`;

				// Add to inventory
				const fishDbId = await addFishToInventory(userId, modifiedFish);
				modifiedFish.dbId = fishDbId;
				userData.fishes.push(modifiedFish);

				// Only add to stats if NOT a meme fish
				if (modifiedFish.weight <= 35000) {
					userData.totalWeight = (userData.totalWeight || 0) + modifiedFish.weight;
					userData.inventoryWeight = (userData.inventoryWeight || 0) + modifiedFish.weight;
					userData.totalCatches = (userData.totalCatches ?? 0) + 1;
				}

				caughtFishes.push(modifiedFish);

				if (!userData.biggestFish || modifiedFish.weight > userData.biggestFish.weight)
					userData.biggestFish = modifiedFish;

				if (groupId && modifiedFish.weight <= 35000) {
					await updateGroupStats(
						groupId,
						userId,
						userName,
						modifiedFish.weight,
						true,
						modifiedFish
					);
				}

				// Handle "lose_recent_fish" AFTER adding (so we have something to lose)
				if (randomItem?.effect === "lose_recent_fish" && i === 0) {
					if (modifiedFish.dbId) await removeFishFromInventory(userId, modifiedFish.dbId);

					// Remove from local data
					userData.fishes.pop();
					caughtFishes.pop();

					if (modifiedFish.weight <= 35000) {
						userData.totalCatches--;
						userData.totalWeight -= modifiedFish.weight;
						userData.inventoryWeight -= modifiedFish.weight;
						if (groupId) {
							await updateGroupStats(groupId, userId, userName, modifiedFish.weight, false, null);
						}
					}
				}
			}

			if (isTrash) {
				trashProtected =
					userData.debuffs?.some((d) => d.type === "bait_on_trash" && d.remainingUses > 0) ||
					userData.buffs?.some((b) => b.type === "bait_on_trash" && b.remainingUses > 0);
			}

			await handleBuffDecrement(userData, {
				caughtFish: !!(modifiedFish && !isTrash),
				caughtTrash: isTrash,
				isRare: !!(modifiedFish && modifiedFish.isRare),
				isFirstCatchOfCommand: i === 0
			});
		}

		if (randomItem?.type !== "trash" || !trashProtected) {
			userData.baits--;
		}
		userData.totalBaitsUsed = (userData.totalBaitsUsed ?? 0) + 1;

		// Check inventory limit
		const currentMaxInventory = getMaxInventory(userData);

		while (userData.fishes.length > currentMaxInventory) {
			// Find candidates: prioritize old common fish (never rare)
			const candidates = [];
			for (let i = 0; i < userData.fishes.length; i++) {
				if (
					!caughtFishes.includes(userData.fishes[i]) &&
					!userData.fishes[i].isRare &&
					!userData.fishes[i].isLocked
				) {
					candidates.push({ index: i, fish: userData.fishes[i] });
				}
			}

			// If no old common fish, consider newly caught common fish
			if (candidates.length === 0) {
				for (let i = 0; i < userData.fishes.length; i++) {
					if (!userData.fishes[i].isRare && !userData.fishes[i].isLocked) {
						candidates.push({ index: i, fish: userData.fishes[i] });
					}
				}
			}

			// Se todos os peixes forem raros, interrompe o descarte para não perder raros!
			if (candidates.length === 0) {
				break;
			}

			// Sort candidates by weight
			candidates.sort((a, b) => a.fish.weight - b.fish.weight);

			// Pick one of the top 3 lightest candidates
			const poolSize = Math.min(3, candidates.length);
			const randomIndex = Math.floor(Math.random() * poolSize);
			const chosenCandidate = candidates[randomIndex];

			const removed = chosenCandidate.fish;
			const smallestIndex = chosenCandidate.index;

			if (removed.dbId) {
				await removeFishFromInventory(userId, removed.dbId);
				userData.fishes.splice(smallestIndex, 1);
				if (removed.weight <= 35000) userData.inventoryWeight -= removed.weight;
				effectMessage += `\n\n> ⚠️ Inventário cheio! O peixe *${removed.name}* (${removed.weight.toFixed(2)}kg) foi solto.`;
			} else {
				// Safety fallback if DB sync failed, just remove from memory array to avoid infinite loop
				userData.fishes.splice(smallestIndex, 1);
				if (removed.weight <= 35000) userData.inventoryWeight -= removed.weight;
			}
		}

		await saveUserData(userData);
		fishingCooldowns[userId] = now + currentCooldown;

		telemetry.setAttrs({
			"ravena.pesca.baits_remaining": userData.baits ?? 0,
			"ravena.pesca.baits_max": getMaxBaits(userData),
			"ravena.pesca.next_bait_minutes":
				(userData.baits ?? 0) >= getMaxBaits(userData)
					? 0
					: Math.ceil(getNextBaitRegenTime(userData).secondsUntilNextBait / 60)
		});

		// Montar mensagem
		let targetJid = null;
		let targetText = "";

		if (mentionPessoa.length > 0) {
			targetJid = mentionPessoa[0];
		}

		const mentionArg = Array.isArray(args)
			? args.find((a) => typeof a === "string" && a.startsWith("@"))
			: null;
		if (mentionArg) {
			const cleanDigits = mentionArg.replace(/^@/, "").replace(/\D/g, "");
			if (!targetJid && cleanDigits.length >= 7) {
				targetJid = `${cleanDigits}@s.whatsapp.net`;
			}
			if (cleanDigits.length >= 7) {
				targetText = `@${cleanDigits}`;
			} else if (!targetJid) {
				targetText = mentionArg;
			}
		}

		if (!targetJid && !targetText) {
			const quotedParticipant =
				message.quotedParticipant ??
				message.origin?.quotedParticipant ??
				message.quotedMsg?.author ??
				message.origin?.quotedMsg?.author ??
				message.quotedMsg?.participant ??
				message.origin?.quotedMsg?.participant;
			if (quotedParticipant) {
				targetJid = quotedParticipant;
			}
		}

		if (targetJid && !targetText) {
			const cleanNum = targetJid.split("@")[0].replace(/\D/g, "");
			targetText = cleanNum ? `@${cleanNum}` : `@${targetJid.split("@")[0]}`;
		}

		if (targetJid && !mentionPessoa.includes(targetJid)) {
			mentionPessoa.push(targetJid);
		}

		const extraMsg = targetText ? `, segurando firme na vara de ${targetText},` : "";

		if (caughtFishes.length === 0) {
			let biggestFishLine = "";
			if (userData.biggestFish) {
				biggestFishLine = `\n\n> 🐳 Seu maior peixe: ${userData.biggestFish.name} (${userData.biggestFish.weight.toFixed(2)} kg)`;
			}

			return new ReturnMessage({
				chatId,

				content: `🎣 ${userName} jogou a linha${extraMsg} e... ${effectMessage}${biggestFishLine}\n\n> 🐛 Iscas restantes: ${userData.baits}/${getMaxBaits(userData)}${getBaitCountdownSuffix(userData)}`,

				reaction: "🎣",

				options: {
					quotedMessageId: message.origin.id._serialized,
					mentions: mentionPessoa,
					goReply: message.origin
				}
			});
		}

		let fishMessage;

		if (caughtFishes.length > 1) {
			const fishDetails = caughtFishes
				.map((fish) => `*${fish.name}* (_${fish.weight.toFixed(2)} kg_)`)
				.join(" e ");

			fishMessage = `🎣 ${userName}${extraMsg} pescou ${fishDetails}!`;
		} else {
			const fish = caughtFishes[0];

			if (fish.isRare) {
				const chanceFinal = getCaughtLegendaryChanceText(fish);
				fishMessage = `🏆 INCRÍVEL! _${userName}_${extraMsg} capturou um(a) _raríssimo_ *${fish.name}* de _${fish.weight.toFixed(2)} kg_! (${fish.emoji} ${chanceFinal} de chance)`;
			} else {
				fishMessage = `🎣 ${userName}${extraMsg} pescou um *${fish.name}* de _${fish.weight.toFixed(2)} kg_!`;
			}
		}

		if (caughtFishes.length === 1) {
			const weight = caughtFishes[0].weight;

			if (weight > weightScaleMsgs[0]) effectMessage = "\n\n👏 *UM MONSTRO!*" + effectMessage;
			else if (weight > weightScaleMsgs[2]) effectMessage = "\n\n👏 *ENORME!*" + effectMessage;
		}

		fishMessage += `\n\n> 🐳 Seu maior peixe: ${userData.biggestFish.name} (${userData.biggestFish.weight.toFixed(2)} kg)`;

		fishMessage += `\n> 🐛 Iscas restantes: ${userData.baits}/${getMaxBaits(userData)}${getBaitCountdownSuffix(userData)}`;

		if (caughtFishes.length === 1 && caughtFishes[0].isRare) {
			fishMessage += `\n> 🐲 *Galeria de lendários:* ✨ ${botUrl()}/pesca`;
		}

		fishMessage += effectMessage;

		const eventBanner = GameEventService.getEventBanner("pesca");
		if (eventBanner) {
			fishMessage += eventBanner;
		}
		// Se for peixe raro, tentar gerar imagem e salvar no histórico
		if (caughtFishes.length === 1 && caughtFishes[0].isRare) {
			return await processLegendaryFishCatch({
				bot,
				message,
				chatId,
				userId,
				userName,
				groupId,
				group,
				mentionPessoa,
				extraMsg,
				rareFish: caughtFishes[0],
				userData,
				effectMessage,
				reaction: "🎣"
			});
		}

		return new ReturnMessage({
			chatId,
			content: fishMessage,
			reaction: "🎣",
			options: {
				quotedMessageId: message.origin.id._serialized,
				mentions: mentionPessoa,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.error("Erro no comando de pesca:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao pescar."
		});
	}
}

async function processLegendaryFishCatch({
	bot,
	message,
	chatId,
	userId,
	userName,
	groupId,
	group,
	mentionPessoa,
	extraMsg = "",
	rareFish,
	userData,
	effectMessage = "",
	reaction = "🎣"
}) {
	const chanceFinal = getCaughtLegendaryChanceText(rareFish);
	let fishMessage = `🏆 INCRÍVEL! _${userName}_${extraMsg} capturou um(a) _raríssimo_ *${rareFish.name}* de _${rareFish.weight.toFixed(2)} kg_! (${rareFish.emoji} ${chanceFinal} de chance)`;

	fishMessage += `\n\n> 🐳 Seu maior peixe: ${userData.biggestFish ? userData.biggestFish.name : rareFish.name} (${(userData.biggestFish ? userData.biggestFish.weight : rareFish.weight).toFixed(2)} kg)`;
	fishMessage += `\n> 🐛 Iscas restantes: ${userData.baits}/${getMaxBaits(userData)}${getBaitCountdownSuffix(userData)}`;
	fishMessage += `\n> 🐲 *Galeria de lendários:* ✨ ${botUrl()}/pesca`;

	if (effectMessage) {
		fishMessage += effectMessage;
	}

	const eventBanner = GameEventService.getEventBanner("pesca");
	if (eventBanner) {
		fishMessage += eventBanner;
	}

	const rareFishResult = await generateRareFishImage(
		bot,
		userName,
		rareFish.name,
		rareFish.weight,
		rareFish.description,
		userId,
		message
	);

	let rareFishImage = null;
	let profileMedia = null;
	let respostaLLM = null;

	if (rareFishResult && rareFishResult.image) {
		rareFishImage = rareFishResult.image;
		profileMedia = rareFishResult.profileMedia;
		respostaLLM = rareFishResult.respostaLLM;
	} else if (rareFishResult && rareFishResult.mimetype) {
		rareFishImage = rareFishResult;
	}

	if (!rareFishImage) {
		const pchPescaRara = path.join(database.databasePath, "rare-fish.jpg");
		rareFishImage = await bot.createMedia(pchPescaRara, "image/jpeg");
	}

	const savedImageName = await saveRareFishImage(rareFishImage, userId, rareFish.name);

	const currentYear = new Date().getFullYear();
	await database.dbRun(
		dbName,
		`INSERT INTO fishing_legendary_history 
        (fish_name, weight, user_id, user_name, group_id, group_name, timestamp, image_name, year)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			rareFish.name,
			rareFish.weight,
			userId,
			userName,
			groupId || null,
			group ? group.name : "chat privado",
			Date.now(),
			savedImageName,
			currentYear
		]
	);

	const groupName = group ? group.name : "chat privado";
	const notificacaoPeixeRaro = new ReturnMessage({
		content: rareFishImage,
		options: {
			caption: `🏆 *${userName}*${extraMsg} capturou um(a) _*${rareFish.name}* LENDÁRIO(A)_ pesando *${rareFish.weight.toFixed(2)} kg* no grupo "${groupName}"! (${rareFish.emoji} ${chanceFinal} de chance)\n\n> 🐲 *Galeria de lendários:* ✨ ${botUrl()}/pesca\n\n> ${bot.id}`,
			mentions: mentionPessoa
		}
	});

	if (bot.grupoLogs) {
		notificacaoPeixeRaro.chatId = bot.grupoLogs;
		const msgsEnviadas = await bot.sendReturnMessages(notificacaoPeixeRaro);
		if (msgsEnviadas[0] && msgsEnviadas[0].pin) msgsEnviadas[0].pin(260000);

		if (profileMedia) {
			const captionAvatarLog = `👤 *Foto de perfil de ${userName} (${userId})*\n\n📝 *Descrição gerada pela IA:* ${respostaLLM || "_Sem descrição gerada_"}`;
			const notificacaoAvatarLog = new ReturnMessage({
				chatId: bot.grupoLogs,
				content: profileMedia,
				options: {
					caption: captionAvatarLog
				}
			});
			await bot.sendReturnMessages(notificacaoAvatarLog);
		}
	}

	if (bot.grupoAvisos && !String(bot.grupoAvisos).includes("newsletter")) {
		notificacaoPeixeRaro.chatId = bot.grupoAvisos;
		const msgsEnviadas = await bot.sendReturnMessages(notificacaoPeixeRaro);
		if (msgsEnviadas[0] && msgsEnviadas[0].pin) msgsEnviadas[0].pin(260000);
	}

	if (bot.grupoAnuncios) {
		notificacaoPeixeRaro.chatId = bot.grupoAnuncios;
		const msgsEnviadas = await bot.sendReturnMessages(notificacaoPeixeRaro);
		if (msgsEnviadas[0] && msgsEnviadas[0].pin) msgsEnviadas[0].pin(260000);
	}

	// Se a pescaria lendária ocorreu no Telegram ou Discord, envia também para os canais de avisos do WhatsApp
	if (bot && (bot.useTelegram || bot.useDiscord)) {
		try {
			await broadcastToWhatsAppNoticeChannels({
				content: rareFishImage,
				options: {
					caption:
						notificacaoPeixeRaro.options?.caption ||
						`🏆 *${userName}*${extraMsg} capturou um(a) _*${rareFish.name}* LENDÁRIO(A)_ pesando *${rareFish.weight.toFixed(2)} kg* no grupo "${groupName}"! (${rareFish.emoji} ${chanceFinal} de chance)\n\n> 🐲 *Galeria de lendários:* ✨ ${botUrl()}/pesca\n\n> ${bot.id}`
				},
				pinDuration: 260000
			});
		} catch (eWa) {
			logger.error(
				`[FishingGame] Erro ao sincronizar pesca lendária para WhatsApp: ${eWa.message || eWa}`
			);
		}
	}

	return new ReturnMessage({
		chatId,
		content: rareFishImage,
		options: {
			caption: fishMessage,
			quotedMessageId: message?.origin?.id?._serialized,
			mentions: mentionPessoa,
			goReply: message?.origin
		},
		reaction
	});
}

/**
 * Pesca em lote utilizando rede (!pesca-rede)
 */
async function netFishCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		const userId = message.author;
		const userName =
			message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Pescador";
		const groupId = message.group;
		const mentionPessoa = Array.isArray(message.mentions)
			? [...message.mentions]
			: Array.isArray(message.origin?.mentionedIds)
				? [...message.origin.mentionedIds]
				: [];

		if (!mentionPessoa.includes(userId)) {
			mentionPessoa.push(userId);
		}

		try {
			const ShadowGardenBonusService = require("../services/ShadowGardenBonusService");
			await ShadowGardenBonusService.syncUserBonuses(userId);
		} catch (syncErr) {
			logger.debug(`[netFishCommand] Falha ao sincronizar bônus da fazenda: ${syncErr.message}`);
		}

		let userData = await getUserData(userId);

		if (!userData) {
			userData = {
				userId,
				name: userName,
				fishes: [],
				totalWeight: 0,
				inventoryWeight: 0,
				biggestFish: null,
				totalCatches: 0,
				totalBaitsUsed: 0,
				totalTrashCaught: 0,
				baits: MAX_BAITS,
				lastBaitRegen: Date.now(),
				buffs: [],
				debuffs: []
			};
			await saveUserData(userData);
		} else {
			userData.name = userName;
		}

		userData = regenerateBaits(userData);

		// Cooldown logic
		const now = Math.floor(Date.now() / 1000);
		let currentCooldown = FISHING_COOLDOWN;

		if (userData.buffs) {
			const cooldownBuff = userData.buffs.find(
				(b) => b.type === "cooldown_reduction" && b.remainingUses > 0
			);
			if (cooldownBuff) {
				currentCooldown *= 1 - cooldownBuff.value;
			}
		}
		if (userData.debuffs) {
			const cooldownDebuff = userData.debuffs.find(
				(d) => d.type === "longer_cooldown" && d.remainingUses > 0
			);
			if (cooldownDebuff) {
				currentCooldown *= cooldownDebuff.value;
			}
		}

		if (fishingCooldowns[userId] && now < fishingCooldowns[userId]) {
			try {
				setTimeout(
					(mo) => {
						mo.react("😴");
					},
					2000,
					message.origin
				);
			} catch (e) {}
			return null;
		}

		if (userData.baits <= 0) {
			try {
				if (bot?.testMode || bot?.database?.testMode) {
					message.origin?.react("🍥");
				} else {
					setTimeout(
						(mo) => {
							mo?.react("🍥");
						},
						3000,
						message.origin
					);
				}
			} catch (e) {}
			return null;
		}

		// Iscas a gastar: nunca mais do que o tamanho máximo do inventário (o excedente viraria descarte)
		const netInventoryLimit = getMaxInventory(userData);
		let iscasUsadas = Math.min(userData.baits, netInventoryLimit);
		if (args && args.length > 0) {
			const requested = parseInt(args[0], 10);
			if (!isNaN(requested)) {
				if (requested <= 0) {
					return new ReturnMessage({
						chatId,
						content: "❌ Quantidade inválida de iscas. Informe um número maior que zero."
					});
				}
				iscasUsadas = Math.min(requested, userData.baits, netInventoryLimit);
			}
		}
		const limitedByInventory =
			iscasUsadas === netInventoryLimit && userData.baits > netInventoryLimit;

		// Cálculo de eficiência
		const baseEfficiency = iscasUsadas < 8 ? 0.5 : 0.75;

		// Doações (acima de R$20: cada R$5 doado aumenta 1%, iniciando em R$21)
		let donateBonus = 0;
		try {
			const donor = await database.getDonorByNumber(userId);
			const valorDoado = donor?.valor || 0;
			if (valorDoado > 20) {
				const pct = 1 + Math.floor((valorDoado - 21) / 5);
				donateBonus = pct * 0.01;
			}
		} catch (err) {
			logger.warn("Erro ao buscar doação para !pesca-rede:", err);
		}

		// Item "Rede de Pesca" (+25% de eficiência, consumido ao usar)
		let netBonus = 0;
		let usedNetItem = false;
		if (userData.buffs) {
			const netBuff = userData.buffs.find((b) => b.type === "fishing_net" && b.remainingUses > 0);
			if (netBuff) {
				netBonus = 0.25;
				usedNetItem = true;
				netBuff.remainingUses -= 1;
				if (netBuff.dbId) {
					await updateBuffUses(netBuff.dbId, netBuff.remainingUses);
				}
			}
		}

		// Eficiência máxima: 150% (1.50)
		const finalEfficiency = Math.min(1.5, baseEfficiency + donateBonus + netBonus);

		// Quantidade de pescas (capturas)
		const rawCatches = iscasUsadas * finalEfficiency;
		let totalCatches = Math.floor(rawCatches);
		const extraChance = rawCatches - totalCatches;
		if (Math.random() < extraChance) {
			totalCatches += 1;
		}
		totalCatches = Math.max(1, totalCatches);

		// Descontar iscas do usuário
		userData.baits -= iscasUsadas;
		userData.totalBaitsUsed = (userData.totalBaitsUsed ?? 0) + iscasUsadas;

		// Obter peixes
		let fishArray = ["Lambari", "Tilápia"];
		try {
			const customVariables = await database.getCustomVariables();
			fishArray = customVariables.peixes;
		} catch (error) {}

		const caughtFishes = [];
		const caughtItems = [];
		const caughtTrash = [];
		let legendaryFish = null;

		const BankService = require("../services/BankService");
		const rewardRates = await BankService.getCurrentRatesSafe();

		for (let i = 0; i < totalCatches; i++) {
			const potentialFish = await getRandomFish(fishArray, false, userData);

			if (potentialFish.isRare) {
				legendaryFish = potentialFish;
				break;
			}

			const randomItem = checkRandomItem(rewardRates);
			let isTrash = false;

			if (randomItem) {
				const itemResult = await applyItemEffect(userData, randomItem);
				userData = itemResult.userData;

				if (randomItem.type === "trash") {
					userData.totalTrashCaught = (userData.totalTrashCaught ?? 0) + 1;
					isTrash = true;
					caughtTrash.push(randomItem);
				} else {
					caughtItems.push(randomItem);
				}
			}

			let fishToKeep = null;
			if (!isTrash) {
				const buffResult = await applyBuffs(userData, potentialFish);
				fishToKeep = buffResult.fish;
				caughtFishes.push(fishToKeep);
			}

			await handleBuffDecrement(userData, {
				caughtFish: !!fishToKeep,
				caughtTrash: isTrash,
				isRare: false,
				isFirstCatchOfCommand: i === 0
			});
		}

		// Se fisgou peixe lendário: ignora outros peixes/buffs/lixos e retorna exclusivamente a mensagem do lendário
		if (legendaryFish) {
			const fishDbId = await addFishToInventory(userId, legendaryFish);
			legendaryFish.dbId = fishDbId;
			userData.fishes.push(legendaryFish);

			if (legendaryFish.weight <= 35000) {
				userData.totalWeight = (userData.totalWeight || 0) + legendaryFish.weight;
				userData.inventoryWeight = (userData.inventoryWeight || 0) + legendaryFish.weight;
				userData.totalCatches = (userData.totalCatches ?? 0) + 1;
			}

			if (!userData.biggestFish || legendaryFish.weight > userData.biggestFish.weight) {
				userData.biggestFish = legendaryFish;
			}

			if (groupId && legendaryFish.weight <= 35000) {
				await updateGroupStats(
					groupId,
					userId,
					userName,
					legendaryFish.weight,
					true,
					legendaryFish
				);
			}

			await saveUserData(userData);
			fishingCooldowns[userId] = now + currentCooldown;

			return await processLegendaryFishCatch({
				bot,
				message,
				chatId,
				userId,
				userName,
				groupId,
				group,
				mentionPessoa,
				extraMsg: "",
				rareFish: legendaryFish,
				userData,
				effectMessage: `\n${getNetBaitSuggestion(userData)}`,
				reaction: "🕸️"
			});
		}

		// Adiciona peixes ao inventário
		for (const fish of caughtFishes) {
			const fishDbId = await addFishToInventory(userId, fish);
			fish.dbId = fishDbId;
			userData.fishes.push(fish);

			if (fish.weight <= 35000) {
				userData.totalWeight = (userData.totalWeight || 0) + fish.weight;
				userData.inventoryWeight = (userData.inventoryWeight || 0) + fish.weight;
				userData.totalCatches = (userData.totalCatches ?? 0) + 1;
			}

			if (!userData.biggestFish || fish.weight > userData.biggestFish.weight) {
				userData.biggestFish = fish;
			}

			if (groupId && fish.weight <= 35000) {
				await updateGroupStats(groupId, userId, userName, fish.weight, true, fish);
			}
		}

		// Descarte de peixes se inventário estiver cheio (protegendo peixes raros)
		const maxInventory = getMaxInventory(userData);
		const discardedFishes = [];

		while (userData.fishes.length > maxInventory) {
			const candidates = [];
			for (let i = 0; i < userData.fishes.length; i++) {
				if (!userData.fishes[i].isRare && !userData.fishes[i].isLocked) {
					candidates.push({ index: i, fish: userData.fishes[i] });
				}
			}

			// Se todos os peixes forem raros, interrompe o descarte para não perder peixes raros!
			if (candidates.length === 0) {
				break;
			}

			candidates.sort((a, b) => a.fish.weight - b.fish.weight);

			const poolSize = Math.min(3, candidates.length);
			const randomIndex = Math.floor(Math.random() * poolSize);
			const chosen = candidates[randomIndex];
			const removed = chosen.fish;

			if (removed.dbId) {
				await removeFishFromInventory(userId, removed.dbId);
			}
			userData.fishes.splice(chosen.index, 1);
			if (removed.weight <= 35000) {
				userData.inventoryWeight -= removed.weight;
			}
			discardedFishes.push(removed);
		}

		await saveUserData(userData);
		fishingCooldowns[userId] = now + currentCooldown;

		// Montagem da mensagem final
		const userTag = userId.includes("@") ? `@${userId.split("@")[0]}` : `@${userId}`;
		const flavorTemplates = [
			`🎣 ${userTag} gastou ${iscasUsadas} iscas e conseguiu fazer uma rede pra pegar ${totalCatches} criaturas de uma vez!`,
			`🕸️ ${userTag} arremessou uma rede pesada usando ${iscasUsadas} iscas e capturou ${totalCatches} criaturas de uma vez!`,
			`🌊 Com ${iscasUsadas} iscas na água, ${userTag} arrastou a rede e trouxe ${totalCatches} criaturas!`,
			`🚢 ${userTag} lançou uma rede épica gastando ${iscasUsadas} iscas e fisgou ${totalCatches} criaturas de uma tacada só!`
		];
		const headerMsg = flavorTemplates[Math.floor(Math.random() * flavorTemplates.length)];

		let contentMsg = `${headerMsg}\n`;
		contentMsg += `> Você pode usar !pesca-rede 100 para especificar quantas iscas usar\n`;
		if (limitedByInventory) {
			contentMsg += `> 🎒 _Iscas limitadas ao tamanho do seu inventário (${netInventoryLimit})._\n`;
		}

		// Criaturas capturadas ordenadas por peso decrescente
		if (caughtFishes.length > 0) {
			caughtFishes.sort((a, b) => b.weight - a.weight);
			contentMsg += `\n🐟 *Criaturas Capturadas:*\n`;
			caughtFishes.forEach((fish, idx) => {
				const modText =
					fish.appliedModifiers && fish.appliedModifiers.length > 0
						? ` _(${fish.appliedModifiers.join(", ")})_`
						: "";
				contentMsg += `  ${idx + 1}. *${fish.name}*: _${fish.weight.toFixed(2)} kg_${modText}\n`;
			});
		} else {
			contentMsg += `\n🐟 _Nenhuma criatura fisgada nesta puxada de rede._\n`;
		}

		// Itens / Buffs obtidos agrupados por quantidade decrescente
		if (caughtItems.length > 0) {
			const itemMap = new Map();
			for (const item of caughtItems) {
				const displayName = item.awardedItemName
					? `${item.name}: ${item.awardedItemName}`
					: item.name;
				const key = displayName;
				if (!itemMap.has(key)) {
					itemMap.set(key, {
						count: 0,
						emoji: item.emoji || "🎁",
						name: displayName,
						runas: 0,
						awardedAmount: 0,
						awardedUnit: item.awardedUnit || ""
					});
				}
				const entry = itemMap.get(key);
				entry.count += 1;
				entry.runas += item.convertedRunas || 0;
				if (item.awardedAmount > 0) {
					entry.awardedAmount += item.awardedAmount;
					if (item.awardedUnit) entry.awardedUnit = item.awardedUnit;
				}
			}
			const aggregatedItems = Array.from(itemMap.values()).sort(
				(a, b) => b.count - a.count || a.name.localeCompare(b.name)
			);
			contentMsg += `\n✨ *Itens & Buffs Obtidos:*\n`;
			aggregatedItems.forEach((item) => {
				const runasNote = item.runas > 0 ? ` _(teto atingido ➔ +${formatRunas(item.runas)})_` : "";
				const awardNote =
					item.awardedAmount > 0
						? ` _(+${item.awardedAmount.toLocaleString("pt-BR")} ${item.awardedUnit})_`
						: "";
				contentMsg += `  • ${item.count}x ${item.emoji} *${item.name}*${awardNote}${runasNote}\n`;
			});
		}

		// Lixos pescados agrupados por quantidade decrescente
		if (caughtTrash.length > 0) {
			const trashMap = new Map();
			for (const trash of caughtTrash) {
				const key = trash.name;
				if (!trashMap.has(key)) {
					trashMap.set(key, { count: 0, emoji: trash.emoji || "👞", name: trash.name });
				}
				trashMap.get(key).count += 1;
			}
			const aggregatedTrash = Array.from(trashMap.values()).sort(
				(a, b) => b.count - a.count || a.name.localeCompare(b.name)
			);
			contentMsg += `\n🗑️ *Lixos Recolhidos:*\n`;
			aggregatedTrash.forEach((trash) => {
				contentMsg += `  • ${trash.count}x ${trash.emoji} ${trash.name}\n`;
			});
		}

		// Criaturas descartadas (inventário cheio - exibe apenas quantidade e peso total)
		if (discardedFishes.length > 0) {
			const totalDiscardedWeight = discardedFishes.reduce(
				(acc, f) => acc + (Number(f.weight) || 0),
				0
			);
			const fishWord = discardedFishes.length === 1 ? "criatura" : "criaturas";
			contentMsg += `\n⚠️ *Criaturas Descartadas (inventário cheio):*\n`;
			contentMsg += `  • ${discardedFishes.length} ${fishWord} descartadas (Total: _${totalDiscardedWeight.toFixed(2)} kg_)\n`;
		}

		contentMsg += `\n> 🎒 Inventário: ${userData.fishes.length}/${maxInventory} | 🐛 Iscas restantes: ${userData.baits}/${getMaxBaits(userData)}${getBaitCountdownSuffix(userData)}`;
		contentMsg += `\n${getNetBaitSuggestion(userData)}`;

		const eventBanner = GameEventService.getEventBanner("pesca");
		if (eventBanner) {
			contentMsg += `\n${eventBanner}`;
		}

		return new ReturnMessage({
			chatId,
			content: contentMsg,
			reaction: "🕸️",
			options: {
				quotedMessageId: message?.origin?.id?._serialized,
				mentions: mentionPessoa,
				goReply: message?.origin
			}
		});
	} catch (error) {
		logger.error("Erro no comando netFishCommand:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao pescar com rede."
		});
	}
}

async function fishingDataCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		const userId = message.author;
		const userName =
			message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Pescador";

		try {
			const ShadowGardenBonusService = require("../services/ShadowGardenBonusService");
			await ShadowGardenBonusService.syncUserBonuses(userId);
		} catch (syncErr) {
			logger.debug(
				`[fishingDataCommand] Falha ao sincronizar bônus da fazenda: ${syncErr.message}`
			);
		}

		let userData = await getUserData(userId);

		if (!userData) {
			return new ReturnMessage({ chatId, content: `🎣 ${userName}, use !pescar para começar.` });
		}

		userData = regenerateBaits(userData);
		await saveUserData(userData);

		const maxBaits = getMaxBaits(userData);
		const maxInventory = getMaxInventory(userData);
		const fishes = userData.fishes;

		let msg = `🎣 *Ficha do Pescador: ${userName}*\n\n`;

		// Stats
		const baitLimitNotice = maxBaits >= BAITS_HARD_CAP ? " (iscas máximas no limite!)" : "";
		msg += `🐛 *Iscas:* ${userData.baits}/${maxBaits}${baitLimitNotice}\n`;
		if (userData.baits < maxBaits) {
			const nextRegen = getNextBaitRegenTime(userData);
			const nextMin = Math.ceil(nextRegen.secondsUntilNextBait / 60);
			const allMin = Math.ceil(nextRegen.secondsUntilAllBaits / 60);

			const allHours = Math.floor(allMin / 60);
			const remMin = allMin % 60;
			let allTimeStr = "";
			if (allHours > 0 && remMin > 0) {
				allTimeStr = `${allHours} ${allHours === 1 ? "hora" : "horas"} e ${remMin} ${remMin === 1 ? "minuto" : "minutos"}`;
			} else if (allHours > 0) {
				allTimeStr = `${allHours} ${allHours === 1 ? "hora" : "horas"}`;
			} else {
				allTimeStr = `${remMin} ${remMin === 1 ? "minuto" : "minutos"}`;
			}

			const targetDateStr = new Intl.DateTimeFormat("pt-BR", {
				timeZone: "America/Sao_Paulo",
				day: "2-digit",
				month: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				hour12: false
			})
				.format(nextRegen.allBaitsTime)
				.replace(",", "");

			msg += `> Próxima em ${nextMin} min, todas em ${allTimeStr} (${targetDateStr})\n`;
		}
		msg += `🎒 *Inventário:* ${fishes.length}/${maxInventory}\n`;
		msg += `🎣 *Arremessos:* ${userData.totalBaitsUsed ?? 0}\n`;
		msg += `🗑️ *Lixos:* ${userData.totalTrashCaught ?? 0}\n`;
		msg += `🐟 *Capturas:* ${userData.totalCatches ?? 0}\n\n`;

		// Buffs & Debuffs
		const allBuffs = [];
		if (userData.buffs) allBuffs.push(...userData.buffs.map((b) => ({ ...b, isDebuff: false })));
		if (userData.debuffs) allBuffs.push(...userData.debuffs.map((b) => ({ ...b, isDebuff: true })));

		if (allBuffs.length > 0) {
			const combinedItems = [...UPGRADES, ...DOWNGRADES];
			const activeEffects = {};
			const equipmentItems = {};

			for (const buff of allBuffs) {
				const refItem = combinedItems.find((i) => i.name === buff.originalName);
				const icon = refItem ? refItem.emoji : buff.isDebuff ? "🕯️" : "✨";
				const key = buff.originalName;

				if (buff.remainingUses > 100) {
					if (!equipmentItems[key]) {
						equipmentItems[key] = { ...buff, icon, value: 0, count: 0 };
					}
					equipmentItems[key].value += buff.value;
					equipmentItems[key].count += 1;
				} else {
					if (!activeEffects[key]) {
						activeEffects[key] = { ...buff, icon, remainingUses: 0 };
					}
					activeEffects[key].remainingUses += buff.remainingUses;
				}
			}

			const activeList = Object.values(activeEffects).sort(
				(a, b) => a.remainingUses - b.remainingUses
			);
			const equipList = Object.values(equipmentItems).sort((a, b) =>
				a.originalName.localeCompare(b.originalName)
			);

			if (activeList.length > 0) {
				msg += `✨ *Efeitos Ativos:*\n`;
				for (const buff of activeList) {
					msg += `${buff.icon} ${buff.originalName} (${buff.remainingUses}x)\n`;
				}
				msg += `\n`;
			}

			if (equipList.length > 0) {
				msg += `🧳 *Equipamentos:*\n`;
				for (const buff of equipList) {
					let bonusText = "";
					if (buff.type === "inventory_slot") bonusText = `(+${buff.value} inv.)`;
					else if (buff.type === "max_baits") bonusText = `(+${buff.value} iscas)`;
					else bonusText = `(Perm.)`;
					const countPrefix = buff.count > 1 ? `${buff.count}x ` : "";
					msg += `${buff.icon} ${countPrefix}${buff.originalName} ${bonusText}\n`;
				}
				msg += `\n`;
			}
		}

		// Inventory
		msg += `📦 *Meus Pescados:*\n`;
		if (fishes.length === 0) {
			msg += `_Nenhum peixe no momento._\n`;
		} else {
			const sortedFishes = [...fishes].sort((a, b) => b.weight - a.weight);
			let totalWeight = 0;
			sortedFishes.forEach((fish, index) => {
				totalWeight += fish.weight;
				const rareMark = fish.isRare ? ` ${fish.emoji} RARO!` : "";
				const lockMark = fish.isLocked ? " 🔒" : "";
				msg += `${index + 1}. ${fish.name}: ${fish.weight.toFixed(2)} kg${rareMark}${lockMark}\n`;
			});
			msg += `\n⚖️ *Peso Total:* ${totalWeight.toFixed(2)} kg\n`;
		}

		msg += `\n> Saiba mais sobre o jogo enviando:\n> !pesca-info`;

		return new ReturnMessage({
			chatId,
			content: msg,
			options: { quotedMessageId: message.origin.id._serialized, goReply: message.origin }
		});
	} catch (error) {
		logger.error("Erro fishingData:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao ver ficha."
		});
	}
}

/**
 * Abandona todos os peixes do inventário do usuário após confirmação dentro de 1 minuto
 */
async function abandonFishCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		const userId = message.author;
		const userName =
			message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Pescador";

		const userData = await getUserData(userId);

		if (!userData || !userData.fishes || userData.fishes.length === 0) {
			return new ReturnMessage({
				chatId,
				content: `🎣 ${userName}, seu inventário de peixes já está vazio!`,
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		}

		const now = Date.now();
		// Limpa confirmações expiradas
		for (const [id, exp] of abandonConfirmations.entries()) {
			if (now > exp) {
				abandonConfirmations.delete(id);
			}
		}

		const pendingTime = abandonConfirmations.get(userId);

		if (pendingTime && now <= pendingTime) {
			abandonConfirmations.delete(userId);

			const keptLocked = (userData.fishes || []).filter((f) => f.isLocked);
			const fishCount = userData.fishes.length - keptLocked.length;
			await clearInventory(userId);
			userData.fishes = keptLocked;
			userData.inventoryWeight = keptLocked.reduce(
				(sum, f) => sum + (f.weight <= 35000 ? f.weight : 0),
				0
			);
			await saveUserData(userData);

			const keptNote =
				keptLocked.length > 0
					? `\n\n🔒 *${keptLocked.length} peixe(s) bloqueado(s)* foram mantidos no inventário.`
					: "";

			return new ReturnMessage({
				chatId,
				reaction: "🗑️",
				content: `🗑️ *Inventário Limpo com Sucesso!*\n\n${userName}, ${fishCount} peixe(s) foram abandonados.${keptNote}`,
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		}

		// Primeira execução ou confirmação expirada: define janela de 1 minuto
		abandonConfirmations.set(userId, now + 60 * 1000);

		const sortedFishes = [...userData.fishes].sort((a, b) => b.weight - a.weight);
		let totalWeight = 0;
		let fishList = "";
		sortedFishes.forEach((fish, index) => {
			totalWeight += fish.weight;
			const rareMark = fish.isRare ? ` ${fish.emoji ?? "✨"} RARO!` : "";
			const lockMark = fish.isLocked ? " 🔒 BLOQUEADO (será mantido)" : "";
			fishList += `${index + 1}. ${fish.name}: ${fish.weight.toFixed(2)} kg${rareMark}${lockMark}\n`;
		});
		const lockedCount = sortedFishes.filter((f) => f.isLocked).length;

		let msg = `⚠️ *CONFIRMAÇÃO: ABANDONAR PEIXES* ⚠️\n\n`;
		msg += `Olá, ${userName}! Você solicitou o descarte do seu inventário de peixes.\n\n`;
		msg += `📦 *Inventário Atual (${sortedFishes.length} peixe${sortedFishes.length > 1 ? "s" : ""}):*\n`;
		msg += `${fishList}\n`;
		msg += `⚖️ *Peso Total:* ${totalWeight.toFixed(2)} kg\n\n`;
		msg += `🚨 *Atenção:* Essa ação é irreversível e removerá permanentemente todos os peixes listados acima!\n`;
		if (lockedCount > 0) {
			msg += `\n🔒 *${lockedCount} peixe(s) bloqueado(s)* serão mantidos no inventário.\n`;
		}
		msg += `⏳ Para confirmar, envie *!pesca-abandonar* novamente dentro de *1 minuto*.`;

		return new ReturnMessage({
			chatId,
			reaction: "⚠️",
			content: msg,
			options: {
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.error("Erro abandonFishCommand:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao processar abandono de peixes."
		});
	}
}

/**
 * Disponibilidade mensal dos lendários (mesma regra do limite mensal aplicado em getRandomFish).
 * @returns {Promise<{monthlyMap: Map, totalAvailableMonth: number, totalMonthlyLimit: number}>}
 */
async function getLegendaryMonthlyAvailability(date = new Date()) {
	const startOfMonth = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
	const monthlyRows = await database.dbAll(
		dbName,
		"SELECT fish_name, COUNT(*) as c FROM fishing_legendary_history WHERE timestamp >= ? GROUP BY fish_name",
		[startOfMonth]
	);
	const monthlyMap = new Map((monthlyRows || []).map((r) => [r.fish_name, r.c]));

	let totalAvailableMonth = 0;
	let totalMonthlyLimit = 0;
	for (const fish of RARE_FISH) {
		const limit = fish.monthlyLimit || 1;
		totalMonthlyLimit += limit;
		totalAvailableMonth += Math.max(0, limit - (monthlyMap.get(fish.name) || 0));
	}
	return { monthlyMap, totalAvailableMonth, totalMonthlyLimit };
}

/**
 * Faz parse dos argumentos de bloqueio/desbloqueio de peixe: Nome_do_Peixe [peso opcional]
 * Suporta formatos como "115,2", "120.3", "150kg", "180 kg".
 */
function parseFishLockArgs(argsText) {
	if (!argsText || !argsText.trim()) return null;
	const parts = argsText.trim().split(/\s+/);
	if (parts.length === 0) return null;

	let weight = null;
	const nameParts = [...parts];

	if (nameParts.length >= 2 && /^kg$/i.test(nameParts[nameParts.length - 1])) {
		const potentialNum = nameParts[nameParts.length - 2].replace(",", ".");
		const parsed = parseFloat(potentialNum);
		if (!isNaN(parsed) && parsed > 0) {
			weight = parsed;
			nameParts.splice(nameParts.length - 2, 2);
		}
	} else if (nameParts.length >= 1) {
		const last = nameParts[nameParts.length - 1];
		const match = last.match(/^(\d+(?:[.,]\d+)?)(?:kg)?$/i);
		if (match) {
			const parsed = parseFloat(match[1].replace(",", "."));
			if (!isNaN(parsed) && parsed > 0) {
				weight = parsed;
				nameParts.pop();
			}
		}
	}

	const fishName = nameParts.join(" ").trim();
	if (!fishName) return null;

	return { fishName, weight };
}

/**
 * Bloqueia um peixe por nome (ou nome + peso) contra venda no banco e web
 */
async function lockFishCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		const userId = message.author;
		const cleanUser = String(userId).replace(/@.*$/, "");
		const argsText = Array.isArray(args) ? args.join(" ") : String(args || "");

		const parsed = parseFishLockArgs(argsText);
		if (!parsed) {
			return new ReturnMessage({
				chatId,
				content:
					"🔒 Uso: *!peixe-bloquear <Nome do Peixe> [peso opcional]*\n\nExemplos:\n• `!peixe-bloquear Salmão` (bloqueia todos com esse nome)\n• `!peixe-bloquear Tubarão 120.3` ou `!peixe-bloquear Atum 150kg`\n\nPeixes bloqueados não podem ser vendidos no `!banco-vender` nem pelo painel web.",
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		}

		const { fishName: rawFishName, weight } = parsed;
		// Nome digitado com markdown (*, _, ~, crase) não pode ir cru para o match:
		// o inventário guarda "Piracanjuba", não "*piracanjuba*".
		const fishName = normalizeFishName(rawFishName);
		if (!fishName) {
			return new ReturnMessage({
				chatId,
				content:
					"🔒 Informe um nome de peixe válido (ex: `!peixe-bloquear Salmão` ou `!peixe-bloquear Tubarão 120.3`).",
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		}

		// 1. Atualiza peixes existentes no inventário
		let updateRes;
		if (weight !== null) {
			updateRes = await database.dbRun(
				dbName,
				`UPDATE fishing_inventory SET is_locked = 1 
				 WHERE (user_id = ? OR user_id = ?) 
				 AND LOWER(name) = LOWER(?) 
				 AND ABS(weight - ?) < 0.05`,
				[userId, cleanUser, fishName, weight]
			);
		} else {
			updateRes = await database.dbRun(
				dbName,
				`UPDATE fishing_inventory SET is_locked = 1 
				 WHERE (user_id = ? OR user_id = ?) 
				 AND LOWER(name) = LOWER(?)`,
				[userId, cleanUser, fishName]
			);
		}

		// 2. Insere regra persistente em fishing_locked_rules
		await database.dbRun(
			dbName,
			`INSERT INTO fishing_locked_rules (user_id, fish_name, weight, created_at) VALUES (?, ?, ?, ?)`,
			[userId, fishName.toLowerCase(), weight, Date.now()]
		);

		const count = updateRes?.changes ?? 0;
		const weightStr = weight !== null ? ` com peso ~${weight} kg` : "";
		const countStr =
			count > 0 ? `\n📦 *${count} peixe(s)* já no seu inventário foram marcados com 🔒.` : "";
		const noFishNote =
			count === 0
				? `\n⚠️ Nenhum peixe com esse nome${weight !== null ? " e peso" : ""} está no seu inventário agora. A regra fica salva e protege os peixes desse tipo que você pescar.`
				: "";

		return new ReturnMessage({
			chatId,
			content: `🔒 *Peixe Bloqueado com Sucesso!*\n\nPeixes do tipo *${fishName}*${weightStr} foram bloqueados contra venda.${countStr}${noFishNote}\n\nPara desbloquear, envie:\n• \`!peixe-desbloquear ${fishName}${weight !== null ? " " + weight : ""}\``,
			options: {
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.error("Erro lockFishCommand:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao bloquear peixe.",
			options: {
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	}
}

/**
 * Desbloqueia um peixe por nome (ou nome + peso) permitindo a venda
 */
async function unlockFishCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		const userId = message.author;
		const cleanUser = String(userId).replace(/@.*$/, "");
		const argsText = Array.isArray(args) ? args.join(" ") : String(args || "");

		const parsed = parseFishLockArgs(argsText);
		if (!parsed) {
			return new ReturnMessage({
				chatId,
				content:
					"🔓 Uso: *!peixe-desbloquear <Nome do Peixe> [peso opcional]*\n\nExemplos:\n• `!peixe-desbloquear Salmão`\n• `!peixe-desbloquear Tubarão 120.3`",
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		}

		const { fishName: rawFishName, weight } = parsed;
		const fishName = normalizeFishName(rawFishName);
		if (!fishName) {
			return new ReturnMessage({
				chatId,
				content:
					"🔓 Informe um nome de peixe válido (ex: `!peixe-desbloquear Salmão` ou `!peixe-desbloquear Tubarão 120.3`).",
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		}

		// 1. Remove peixes travados no inventário
		let updateRes;
		if (weight !== null) {
			updateRes = await database.dbRun(
				dbName,
				`UPDATE fishing_inventory SET is_locked = 0 
				 WHERE (user_id = ? OR user_id = ?) 
				 AND LOWER(name) = LOWER(?) 
				 AND ABS(weight - ?) < 0.05`,
				[userId, cleanUser, fishName, weight]
			);
		} else {
			updateRes = await database.dbRun(
				dbName,
				`UPDATE fishing_inventory SET is_locked = 0 
				 WHERE (user_id = ? OR user_id = ?) 
				 AND LOWER(name) = LOWER(?)`,
				[userId, cleanUser, fishName]
			);
		}

		// 2. Remove regra persistente (match normalizado em JS para remover também regras antigas com markdown)
		const existingRules = await database.dbAll(
			dbName,
			`SELECT id, fish_name, weight FROM fishing_locked_rules WHERE (user_id = ? OR user_id = ?)`,
			[userId, cleanUser]
		);
		const normalizedTarget = fishName.toLowerCase();
		const ruleIdsToDelete = (existingRules || [])
			.filter((rule) => {
				if (normalizeFishName(rule.fish_name).toLowerCase() !== normalizedTarget) return false;
				if (weight === null) return true;
				return rule.weight !== null && Math.abs(Number(rule.weight) - weight) < 0.05;
			})
			.map((rule) => rule.id);

		if (ruleIdsToDelete.length > 0) {
			const placeholders = ruleIdsToDelete.map(() => "?").join(",");
			await database.dbRun(
				dbName,
				`DELETE FROM fishing_locked_rules WHERE id IN (${placeholders})`,
				ruleIdsToDelete
			);
		}

		const count = updateRes?.changes ?? 0;
		const weightStr = weight !== null ? ` com peso ~${weight} kg` : "";
		const countStr = count > 0 ? `\n📦 *${count} peixe(s)* no seu inventário foram liberados.` : "";

		return new ReturnMessage({
			chatId,
			content: `🔓 *Peixe Desbloqueado com Sucesso!*\n\nPeixes do tipo *${fishName}*${weightStr} agora podem ser vendidos normalmente no banco e painel web.${countStr}`,
			options: {
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.error("Erro unlockFishCommand:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao desbloquear peixe.",
			options: {
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	}
}

/**
 * Status de disponibilidade no mês de um lendário: "🟢 `1/1 disp.`" ou "🔴 *Esgotado*".
 */
function formatLegendaryStatus(fish, monthlyMap) {
	const limit = fish.monthlyLimit || 1;
	const remaining = Math.max(0, limit - (monthlyMap.get(fish.name) || 0));
	return remaining > 0 ? `🟢 \`${remaining}/${limit} disp.\`` : "🔴 *Esgotado*";
}

/**
 * Mostra os peixes lendários que foram pescados
 */
async function legendaryFishCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		let yearFilter = 2026;
		if (args && args[0] && args[0].match(/^\d{4}$/)) {
			yearFilter = parseInt(args[0]);
		}

		let query = "SELECT * FROM fishing_legendary_history";
		const params = [];
		if (yearFilter) {
			query += " WHERE year = ?";
			params.push(yearFilter);
		}
		query += " ORDER BY timestamp DESC";

		const legendaryFishes = await database.dbAll(dbName, query, params);

		if (legendaryFishes.length === 0) {
			return new ReturnMessage({
				chatId,
				content: `🐉 Ainda não foram pescados peixes lendários${yearFilter ? ` em ${yearFilter}` : ""}.`
			});
		}

		const eventLegendaryMult = GameEventService.getMultiplier("pesca", "lendario");
		const { monthlyMap, totalAvailableMonth, totalMonthlyLimit } =
			await getLegendaryMonthlyAvailability();

		const rareFishListItems = await Promise.all(
			RARE_FISH.map(async (f) => {
				let countQuery = "SELECT COUNT(*) as c FROM fishing_legendary_history WHERE fish_name = ?";
				const countParams = [f.name];
				if (yearFilter) {
					countQuery += " AND year = ?";
					countParams.push(yearFilter);
				}

				const countRow = await database.dbGet(dbName, countQuery, countParams);

				return `  ${f.emoji} *${f.name}*: \`${formatLegendaryChance(f, eventLegendaryMult)}\` | ${formatLegendaryStatus(f, monthlyMap)} | ~${f.weightBonus}kg | ${countRow?.c || 0} pescados${yearFilter ? ` em ${yearFilter}` : ""}`;
			})
		);
		const rareFishList = rareFishListItems.join("\n");

		let textMessage = `🌊 *Lista de Peixes Lendários* 🎣 (${totalAvailableMonth}/${totalMonthlyLimit} disponíveis este mês)\n`;
		if (eventLegendaryMult > 1.0) {
			textMessage += `🔥 _Evento ativo: chance de lendários multiplicada por ${eventLegendaryMult}x!_\n`;
		}
		textMessage += `${getLegendaryPhaseLine()}\n${rareFishList}\n\n🏆 *REGISTRO DE PEIXES LENDÁRIOS _${yearFilter}_* 🎖️\n\n`;

		for (let i = 0; i < legendaryFishes.length; i++) {
			const legendary = legendaryFishes[i];
			const date = new Date(legendary.timestamp).toLocaleDateString("pt-BR");
			const medal = i === 0 ? "🥇 " : i === 1 ? "🥈 " : i === 2 ? "🥉 " : `${i + 1}. `;

			textMessage += `${medal}*${legendary.fish_name}* (${legendary.weight.toFixed(2)} kg)\n`;
			textMessage += `   Pescador: ${legendary.user_name}\n`;
			textMessage += `   Local: ${legendary.group_name ?? "misterioso"}\n`;
			textMessage += `   Data: ${date}\n\n`;
		}

		const botDomain = botUrl();
		textMessage += `_Veja a galeria completa com imagens em:_\n🔗 ${botDomain}/pesca`;

		const messages = [];
		messages.push(new ReturnMessage({ chatId, content: textMessage }));

		/*
    if (legendaryFishes.length > 0) {
      textMessage += `📷 *Mostrando imagens das ${Math.min(5, legendaryFishes.length)} lendas mais recentes...*`;
    }
    const legendaryToShow = legendaryFishes.slice(0, 5);
    
    for (const legendary of legendaryToShow) {
      try {
        if (legendary.image_name) {
          const imagePath = path.join(database.databasePath, 'media', legendary.image_name);
          try {
            await fs.access(imagePath);
            const media = await bot.createMedia(imagePath);
            const date = new Date(legendary.timestamp).toLocaleDateString('pt-BR');
            messages.push(new ReturnMessage({
              chatId,
              content: media,
              options: { caption: `🏆 *Peixe Lendário${yearFilter ? ` (${yearFilter})` : ''}*\n\n*${legendary.fish_name}* de ${legendary.weight.toFixed(2)} kg\nPescado por: ${legendary.user_name}\nLocal: ${legendary.group_name ?? 'misterioso'}\nData: ${date}` },
              delay: messages.length * 1000 
            }));
          } catch (imageError) { continue; }
        }
      } catch (e) {}
    }
    */

		if (messages.length === 1) return messages[0];
		return messages;
	} catch (error) {
		logger.error("Erro no comando de peixes lendários:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao mostrar lendas."
		});
	}
}

/**
 * Mostra o ranking de pescaria do grupo atual
 */
async function fishingRankingCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		const groupId = message.group;

		if (!groupId) {
			return new ReturnMessage({ chatId, content: "🎣 Este comando só funciona em grupos." });
		}

		let yearArg = null;
		let rankingType = "biggest";

		// Parse args
		for (const arg of args) {
			if (arg.match(/^\d{4}$/)) yearArg = parseInt(arg);
			else if (arg.toLowerCase() === "quantidade") rankingType = "count";
			else if (arg.toLowerCase() === "pesado") rankingType = "weight";
		}

		let tableName = "fishing_group_stats";
		const params = [groupId];
		let titleSuffix = "";

		if (yearArg && yearArg < 2026) {
			tableName = "fishing_group_stats_history";
			params.push(yearArg);
			titleSuffix = ` (${yearArg})`;
		}

		let query = `SELECT * FROM ${tableName} WHERE group_id = ?`;
		if (yearArg && yearArg < 2026) query += " AND year = ?";

		const groupStats = await database.dbAll(dbName, query, params);

		if (groupStats.length === 0) {
			return new ReturnMessage({
				chatId,
				content: `🎣 Ainda não há dados de pescaria neste grupo${titleSuffix}.`
			});
		}

		const players = groupStats.map((s) => ({
			id: s.user_id,
			name: s.name,
			totalWeight: s.total_weight,
			totalCatches: s.total_catches,
			biggestFish: JSON.parse(s.biggest_fish_json || "null")
		}));

		if (rankingType === "weight") players.sort((a, b) => b.totalWeight - a.totalWeight);
		else if (rankingType === "count") players.sort((a, b) => b.totalCatches - a.totalCatches);
		else
			players.sort((a, b) => {
				if (!a.biggestFish) return 1;
				if (!b.biggestFish) return -1;
				return b.biggestFish.weight - a.biggestFish.weight;
			});

		const rankingTitle =
			rankingType === "weight"
				? "Peso Total"
				: rankingType === "count"
					? "Quantidade Total"
					: "Maior Peixe";
		let rankingMessage = `🏆 *Ranking de Pescaria deste Grupo${titleSuffix}* (${rankingTitle})\n\n`;

		const topPlayers = players.slice(0, 10);
		topPlayers.forEach((player, index) => {
			const medal = index === 0 ? "🥇" : index === 1 ? "🥈" : index === 2 ? "🥉" : `${index + 1}.`;

			if (rankingType === "weight") {
				rankingMessage += `${medal} ${player.name}: ${player.totalWeight.toFixed(2)} kg (${player.totalCatches} peixes)\n`;
			} else if (rankingType === "count") {
				rankingMessage += `${medal} ${player.name}: ${player.totalCatches} peixes (${player.totalWeight.toFixed(2)} kg)\n`;
			} else {
				if (!player.biggestFish) {
					rankingMessage += `${medal} ${player.name}: Ainda não pescou nenhum peixe\n`;
				} else {
					const rareMark = player.biggestFish.isRare ? ` ${player.biggestFish.emoji}` : "";
					rankingMessage += `${medal} ${player.name}: ${player.biggestFish.name} de ${player.biggestFish.weight.toFixed(2)} kg${rareMark}\n`;
				}
			}
		});

		rankingMessage += `\nOutros rankings disponíveis:`;
		if (rankingType !== "biggest") rankingMessage += `\n- !pesca-ranking (sem argumentos)`;
		if (rankingType !== "weight") rankingMessage += `\n- !pesca-ranking pesado`;
		if (rankingType !== "count") rankingMessage += `\n- !pesca-ranking quantidade`;
		if (!yearArg) rankingMessage += `\n- !pesca-ranking 2025`;

		return new ReturnMessage({ chatId, content: rankingMessage });
	} catch (error) {
		logger.error("Erro ao mostrar ranking de pescaria:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao mostrar ranking."
		});
	}
}

async function saveRareFishImage(mediaContent, userId, fishName) {
	try {
		const mediaDir = path.join(database.databasePath, "media");
		try {
			await fs.access(mediaDir);
		} catch (e) {
			await fs.mkdir(mediaDir, { recursive: true });
		}
		const fileName = `peixe_raro_${fishName.replace(/\s+/g, "_")}_${userId.split("@")[0]}_${Date.now()}.jpg`;
		await fs.writeFile(path.join(mediaDir, fileName), Buffer.from(mediaContent.data, "base64"));
		return fileName;
	} catch (e) {
		return null;
	}
}

/**
 * Mostra todas as informações sobre o jogo de pescaria.
 */
async function fishingInfoCommand(bot, message) {
	const chatId = message.group ?? message.author;
	try {
		const stats = await getFishingStats();
		const customVariables = await database.getCustomVariables();
		const fishVariety = customVariables.peixes?.length || 0;

		const eventLegendaryMult = GameEventService.getMultiplier("pesca", "lendario");

		// Consultas agregadas para contagem de lendários (histórico total e mês atual)
		const allTimeRows = await database.dbAll(
			dbName,
			"SELECT fish_name, COUNT(*) as c FROM fishing_legendary_history GROUP BY fish_name"
		);
		const allTimeMap = new Map((allTimeRows || []).map((r) => [r.fish_name, r.c]));

		const { monthlyMap, totalAvailableMonth, totalMonthlyLimit } =
			await getLegendaryMonthlyAvailability();

		let infoMessage = "🎣 *Informações & Estatísticas do Jogo da Pesca* 🎣\n\n";

		infoMessage += "📜 *Regras e Informações Gerais*\n";
		infoMessage += `- *Iscas Máximas:* \`${MAX_BAITS}\` (expansível com itens até \`${BAITS_HARD_CAP}\`)\n`;
		infoMessage += `- *Inventário:* \`${MAX_FISH_PER_USER}\` peixes (expansível com itens até \`${INVENTORY_HARD_CAP}\`)\n`;
		infoMessage += `- *Teto atingido:* itens de inventário/iscas viram Runas no RavenaBank _(${UPGRADES.filter(
			(u) => CAP_OVERFLOW_RUNAS[u.name]
		)
			.map((u) => `${u.emoji} ${u.name}: ${formatRunas(CAP_OVERFLOW_RUNAS[u.name])}`)
			.join(", ")})_\n`;
		infoMessage += `- *Recarga de Isca:* 1 a cada ${BAIT_REGEN_TIME / 60} minutos. _(Não é possível alterar este tempo)_\n`;
		infoMessage += `- *Peso dos Peixes:* de \`${MIN_FISH_WEIGHT}kg\` a \`${MAX_FISH_WEIGHT}kg\`\n`;
		infoMessage += `- *Peixes Comuns:* \`${fishVariety}\` espécies (\`!pesca-peixes\` para ver)\n`;
		infoMessage += `- *Chance de Lixo:* \`${(0.15 * DEFAULT_GLOBAL_FACTORS.trashChance * 100).toFixed(0)}%\` por arremesso\n\n`;

		// Legendary counts and monthly availability
		infoMessage += `🐲 *Peixes Lendários* (${totalAvailableMonth}/${totalMonthlyLimit} disponíveis este mês)\n`;
		if (eventLegendaryMult > 1.0) {
			infoMessage += `🔥 _Evento ativo: chance de lendários multiplicada por ${eventLegendaryMult}x!_\n`;
		} else {
			infoMessage += "_Chance por arremesso, disponibilidade no mês e histórico total:_\n";
		}
		infoMessage += `${getLegendaryPhaseLine()}\n`;

		for (const fish of RARE_FISH) {
			const allTime = allTimeMap.get(fish.name) || 0;
			const statusStr = formatLegendaryStatus(fish, monthlyMap);
			const chanceStr = formatLegendaryChance(fish, eventLegendaryMult);

			infoMessage += `  ${fish.emoji} *${fish.name}*: \`${chanceStr}\` | ${statusStr} | Total: ${allTime}\n`;
		}
		infoMessage += "\n";

		const BankService = require("../services/BankService");
		const rewardRates = await BankService.getCurrentRatesSafe();
		infoMessage +=
			"✨ *Buffs (Itens Benéficos)*\n_Chance por arremesso e melhorias na pescaria:_\n";
		UPGRADES.forEach((item) => {
			const pct = item.chance * DEFAULT_GLOBAL_FACTORS.buffChance * 100;
			const pctStr =
				(pct < 0.1 ? pct.toFixed(3) : pct.toFixed(2)).replace(/0+$/, "").replace(/\.$/, "") + "%";
			let desc = item.description;
			if (item.effect === "waifu_zinthos" || item.effect === "jardim_petalitas") {
				const range = getFishingCurrencyRange(item, rewardRates);
				const unit =
					item.effect === "waifu_zinthos"
						? "Zinthos no Waifuletes"
						: "Petalitas no Jardim das Sombras";
				desc = `Ganha de ${range.min.toLocaleString("pt-BR")} a ${range.max.toLocaleString("pt-BR")} ${unit} (cotação atual +10%)!`;
			}
			infoMessage += `  ${item.emoji} *${item.name}* (\`${pctStr}\`): ${desc}\n`;
		});
		infoMessage += "\n";

		infoMessage += "🔥 *Debuffs (Penalidades)*\n_Chance por arremesso e perigos da pescaria:_\n";
		DOWNGRADES.forEach((item) => {
			const pct = item.chance * DEFAULT_GLOBAL_FACTORS.debuffChance * 100;
			const pctStr =
				(pct < 0.1 ? pct.toFixed(3) : pct.toFixed(2)).replace(/0+$/, "").replace(/\.$/, "") + "%";
			infoMessage += `  ${item.emoji} *${item.name}* (\`${pctStr}\`): ${item.description}\n`;
		});
		infoMessage += "\n";

		infoMessage += `🧹 *Lixos Pescáveis* (\`${(0.15 * DEFAULT_GLOBAL_FACTORS.trashChance * 100).toFixed(0)}%\` de chance)\n`;
		infoMessage += `_Ao pescar lixo, você não ganha peixe nem perde buffs de peso (${TRASH_ITEMS.length} variedades):_\n`;
		infoMessage += `\`${TRASH_ITEMS.map((item) => item.emoji + " " + item.name).join(", ")}\`\n\n`;

		infoMessage += "📊 *Estatísticas Globais de Pesca*\n";
		infoMessage += `🐟 *Total de Peixes Pescados:* ${stats.totalFishCaught}\n`;
		infoMessage += `🐛 *Total de Iscas Usadas:* ${stats.totalBaitsUsed}\n`;
		infoMessage += `🧹 *Total de Lixo Coletado:* ${stats.totalTrashCaught}\n`;
		infoMessage += `🐲 *Total de Lendas Encontradas:* ${stats.totalLegendaryCaught}\n`;
		if (stats.heaviestFishEver.weight > 0) {
			infoMessage += `🏆 *Maior Peixe da História:* ${stats.heaviestFishEver.name} com \`${stats.heaviestFishEver.weight.toFixed(2)} kg\`, pescado por _${stats.heaviestFishEver.userName}_\n`;
		}
		if (stats.mostFishCaughtByUser.totalCatches > 0) {
			infoMessage += `🥇 *Pescador Mais Dedicado:* _${stats.mostFishCaughtByUser.userName}_ com \`${stats.mostFishCaughtByUser.totalCatches}\` peixes pescados\n`;
		}

		const botDomain = botUrl();
		infoMessage += `\n_Veja a galeria completa em:_\n🔗 ${botDomain}/pesca`;

		return new ReturnMessage({ chatId, content: infoMessage });
	} catch (error) {
		logger.error("Erro no comando pesca-info:", error);
		return new ReturnMessage({
			chatId,
			content: "❌ Ocorreu um erro ao buscar as informações da pescaria."
		});
	}
}

/**
 * Gera e retorna um objeto com as estatísticas globais de pesca.
 */
async function getFishingStats() {
	const totals = await database.dbGet(
		dbName,
		`SELECT 
            SUM(total_catches) as totalFishCaught,
            SUM(total_baits_used) as totalBaitsUsed,
            SUM(total_trash_caught) as totalTrashCaught
        FROM fishing_users`
	);

	const legendaries = await database.dbGet(
		dbName,
		"SELECT COUNT(*) as c FROM fishing_legendary_history"
	);

	// Heaviest fish logic: Iterate users and check their biggest_fish_json
	// Or just store heaviest globally? No, querying JSON is hard in basic SQLite without extension.
	// We will select all users with non-null biggest_fish_json and parse.
	// Optimization: Store weight in a separate column in users table? No, let's keep it simple for now as per migration.
	// Actually, migration didn't extract weight. We'll have to parse.

	// Alternative: We have fishing_inventory which has ALL fishes. We can just query max weight there.
	// BUT fishing_inventory might be cleared. 'biggest_fish_json' in users table persists even if inventory cleared.

	const allUsers = await database.dbAll(
		dbName,
		"SELECT name, biggest_fish_json, total_catches FROM fishing_users"
	);

	let heaviestFishEver = { weight: 0 };
	let mostFishCaughtByUser = { totalCatches: 0 };

	for (const u of allUsers) {
		if (u.biggest_fish_json) {
			const bf = JSON.parse(u.biggest_fish_json);
			if (bf && bf.weight < 40000 && bf.weight > heaviestFishEver.weight) {
				// <10000 pra remover zueiras
				heaviestFishEver = { ...bf, userName: u.name };
			}
		}
		if (u.total_catches > mostFishCaughtByUser.totalCatches) {
			mostFishCaughtByUser = { totalCatches: u.total_catches, userName: u.name };
		}
	}

	return {
		totalFishCaught: totals?.totalFishCaught || 0,
		totalBaitsUsed: totals?.totalBaitsUsed || 0,
		totalTrashCaught: totals?.totalTrashCaught || 0,
		totalLegendaryCaught: legendaries?.c || 0,
		heaviestFishEver,
		mostFishCaughtByUser
	};
}

/**
 * Lista todos os tipos de peixes disponíveis
 */
async function listFishTypesCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;

		let fishArray = [];
		try {
			const customVariables = await database.getCustomVariables();
			if (
				customVariables?.peixes &&
				Array.isArray(customVariables.peixes) &&
				customVariables.peixes.length > 0
			) {
				fishArray = customVariables.peixes;
			} else {
				return new ReturnMessage({ chatId, content: "🎣 Ainda não há tipos de peixes definidos." });
			}
		} catch (error) {
			return new ReturnMessage({ chatId, content: "❌ Erro ao buscar tipos de peixes." });
		}

		const sortedFishes = [...fishArray].sort();
		let fishMessage =
			"🐟 *Lista de Peixes Disponíveis*\n_(número de pescados entre parêntese)_\n\n";

		const columns = 2;
		const rows = Math.ceil(sortedFishes.length / columns);

		// Count fishes
		// We can query fishing_inventory for counts.
		// Note: Inventory gets cleared. So this is "currently in inventories".
		// Original code did: "getFishingData... user.fishes.filter...". So it was also based on current inventory.
		// To match original behavior, we query fishing_inventory.

		for (let i = 0; i < rows; i++) {
			for (let j = 0; j < columns; j++) {
				const index = i + j * rows;
				if (index < sortedFishes.length) {
					const fishName = sortedFishes[index];
					const countRow = await database.dbGet(
						dbName,
						"SELECT COUNT(*) as c FROM fishing_inventory WHERE name = ?",
						[fishName]
					);

					fishMessage += `${fishName} (${countRow?.c || 0})`;
					if (j < columns - 1 && i + (j + 1) * rows < sortedFishes.length) {
						fishMessage += " | ";
					}
				}
			}
			fishMessage += "\n";
		}

		fishMessage += `\n*Peixes Raríssimos*:\n`;
		for (const fish of RARE_FISH) {
			const chancePercent = fish.chance * 100 * getLegendaryChanceFactor();
			const countRow = await database.dbGet(
				dbName,
				"SELECT COUNT(*) as c FROM fishing_legendary_history WHERE fish_name = ?",
				[fish.name]
			);
			fishMessage += `${fish.emoji} ${fish.name}: ~${fish.weightBonus}kg (${chancePercent.toFixed(5)}% de chance, ${countRow?.c || 0} pescados até hoje)\n`;
		}

		fishMessage += `\n🐛 Use \`!pesca-info\` para mais informações`;

		return new ReturnMessage({ chatId, content: fishMessage });
	} catch (error) {
		logger.error("Erro ao listar tipos de peixes:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Erro ao listar peixes."
		});
	}
}

async function globalFactorsCommand(bot, message, args, group) {
	if (!args || args.length === 0) {
		// List factors
		const factors = DEFAULT_GLOBAL_FACTORS;
		let msg = "🌍 *Fatores Globais de Pesca* 🌍\n\n";
		for (const [key, val] of Object.entries(factors)) {
			msg += `• *${key}*: ${val}x\n`;
		}
		//msg += "\nPara alterar: `!pesca-global <chave> <valor>`";
		return new ReturnMessage({ chatId: message.group ?? message.author, content: msg });
	}

	// Edit factor (Admin only)
	if (!(await adminUtils.isSuperAdmin(message.author))) {
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Apenas Super Admins podem alterar fatores globais."
		});
	}

	const key = args[0];
	const value = parseFloat(args[1]);

	if (isNaN(value)) {
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Valor inválido."
		});
	}

	const validKeys = Object.keys(DEFAULT_GLOBAL_FACTORS);
	if (!validKeys.includes(key)) {
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: `❌ Chave inválida. Chaves válidas: ${validKeys.join(", ")}`
		});
	}

	DEFAULT_GLOBAL_FACTORS[key] = value;

	return new ReturnMessage({
		chatId: message.group ?? message.author,
		content: `✅ Fator global *${key}* atualizado para *${value}x*.`
	});
}

async function handleAddEffectCmd(bot, message, args, isDebuff) {
	const chatId = message.group ?? message.author;
	if (!adminUtils.isSuperAdmin(message.author)) return;

	if (args.length < 2)
		return new ReturnMessage({
			chatId,
			content: `❌ Uso: !psc-add${isDebuff ? "Debuff" : "Buff"} <@user|global> <nome>`
		});

	const target = args[0];
	const effectNameInput = args.slice(1).join(" ").toLowerCase();

	const list = isDebuff ? DOWNGRADES : UPGRADES;
	const item = list.find((i) => i.name.toLowerCase() === effectNameInput);

	if (!item) {
		return new ReturnMessage({
			chatId,
			content: `❌ ${isDebuff ? "Debuff" : "Buff"} '${effectNameInput}' não encontrado.`
		});
	}

	let value = item.value;
	if (value === undefined && (item.minValue !== undefined || item.maxValue !== undefined)) {
		value = Math.floor(Math.random() * (item.maxValue - item.minValue + 1)) + item.minValue;
	}

	const buff = {
		type: item.effect,
		value,
		minValue: item.minValue,
		maxValue: item.maxValue,
		remainingUses: item.duration || 1,
		originalName: item.name
	};

	if (item.effect === "inventory_slot") buff.remainingUses = 999999;

	if (target.toLowerCase() === "global") {
		await database.dbRun(
			dbName,
			`INSERT INTO fishing_buffs 
            (user_id, effect_type, is_debuff, value, min_value, max_value, remaining_uses, original_name)
            SELECT user_id, ?, ?, ?, ?, ?, ?, ? FROM fishing_users`,
			[
				buff.type,
				isDebuff ? 1 : 0,
				buff.value,
				buff.minValue,
				buff.maxValue,
				buff.remainingUses,
				buff.originalName
			]
		);

		return new ReturnMessage({
			chatId,
			content: `✅ ${isDebuff ? "Debuff" : "Buff"} '${item.name}' adicionado a todos os usuários.`
		});
	} else {
		const userId = target.replace(/\D/g, "");
		if (!userId) return new ReturnMessage({ chatId, content: "❌ ID de usuário inválido." });

		await addBuff(userId, buff, isDebuff);
		return new ReturnMessage({
			chatId,
			content: `✅ ${isDebuff ? "Debuff" : "Buff"} '${item.name}' adicionado para ${target}.`
		});
	}
}

async function addBuffCmd(bot, message, args, group) {
	return handleAddEffectCmd(bot, message, args, false);
}

async function addDebuffCmd(bot, message, args, group) {
	return handleAddEffectCmd(bot, message, args, true);
}

async function addFishCmd(bot, message, args, group) {
	const chatId = message.group ?? message.author;
	if (!adminUtils.isSuperAdmin(message.author)) return;

	if (args.length < 4)
		return new ReturnMessage({
			chatId,
			content: "❌ Uso: !psc-addFish <@user|global> <group_id> <peso> <nome...>"
		});

	const target = args[0];
	const groupId = args[1];
	const weightStr = args[2];
	const weight = parseFloat(weightStr.replace(",", "."));

	if (isNaN(weight)) return new ReturnMessage({ chatId, content: "❌ Peso inválido." });

	const fishName = args.slice(3).join(" ");

	const fish = {
		name: fishName,
		weight,
		timestamp: Date.now(),
		isRare: false,
		emoji: "🐟",
		data_json: {}
	};

	const rare = RARE_FISH.find((f) => f.name.toLowerCase() === fishName.toLowerCase());
	if (rare) {
		fish.emoji = rare.emoji;
		fish.isRare = true;
	}

	const validGroup = groupId && groupId !== "0" && groupId !== "-" && groupId.includes("@");

	if (target.toLowerCase() === "global") {
		await database.dbRun(
			dbName,
			`INSERT INTO fishing_inventory 
            (user_id, name, weight, is_rare, timestamp, emoji, data_json)
            SELECT user_id, ?, ?, ?, ?, ?, ? FROM fishing_users`,
			[
				fish.name,
				fish.weight,
				fish.isRare ? 1 : 0,
				fish.timestamp,
				fish.emoji,
				JSON.stringify(fish)
			]
		);

		await database.dbRun(
			dbName,
			`UPDATE fishing_users SET 
            total_weight = total_weight + ?,
            inventory_weight = inventory_weight + ?,
            total_catches = total_catches + 1`,
			[fish.weight, fish.weight]
		);

		if (validGroup) {
			// Upsert into fishing_group_stats for all users
			// If entry exists: update weight/catches. If not: insert with this fish as biggest.
			// Note: Does not update biggest_fish for existing entries to avoid complex JSON parsing in SQL.
			await database.dbRun(
				dbName,
				`
                INSERT INTO fishing_group_stats (group_id, user_id, name, total_weight, total_catches, biggest_fish_json)
                SELECT ?, user_id, name, ?, 1, ? FROM fishing_users
                WHERE true
                ON CONFLICT(group_id, user_id) DO UPDATE SET
                total_weight = total_weight + ?,
                total_catches = total_catches + 1`,
				[groupId, fish.weight, JSON.stringify(fish), fish.weight]
			);
		}

		return new ReturnMessage({
			chatId,
			content: `✅ Peixe '${fish.name}' (${fish.weight}kg) adicionado para TODOS os usuários.`
		});
	} else {
		const userId = target.replace(/\D/g, "");
		if (!userId) return new ReturnMessage({ chatId, content: "❌ ID de usuário inválido." });

		let userData = await getUserData(userId);
		if (!userData) {
			userData = {
				userId,
				name: target,
				baits: MAX_BAITS,
				lastBaitRegen: Date.now(),
				totalWeight: 0,
				inventoryWeight: 0,
				totalCatches: 0,
				totalBaitsUsed: 0,
				totalTrashCaught: 0,
				biggestFish: null
			};
		}

		await addFishToInventory(userId, fish);

		userData.fishes = userData.fishes || [];
		userData.fishes.push(fish);
		userData.totalWeight = (userData.totalWeight || 0) + fish.weight;
		userData.inventoryWeight = (userData.inventoryWeight || 0) + fish.weight;
		userData.totalCatches = (userData.totalCatches || 0) + 1;

		if (!userData.biggestFish || fish.weight > userData.biggestFish.weight) {
			userData.biggestFish = fish;
		}

		await saveUserData(userData);

		if (validGroup) {
			await updateGroupStats(groupId, userId, userData.name, fish.weight, true, fish);
		}

		return new ReturnMessage({
			chatId,
			content: `✅ Peixe '${fish.name}' (${fish.weight}kg) adicionado para ${target}.`
		});
	}
}

/**
 * Reseta os dados de pesca para o grupo atual */
async function resetFishingDataCommand(bot, message, args, group) {
	try {
		if (!message.group)
			return new ReturnMessage({
				chatId: message.author,
				content: "❌ Este comando só pode ser usado em grupos."
			});

		const isAdmin = await bot.adminUtils.isAdmin(message.author, group, null, bot);
		if (!isAdmin)
			return new ReturnMessage({
				chatId: message.group,
				content: "❌ Apenas admins podem usar isso."
			});

		const groupId = message.group;

		const stats = await database.dbAll(
			dbName,
			"SELECT * FROM fishing_group_stats WHERE group_id = ?",
			[groupId]
		);
		if (stats.length === 0)
			return new ReturnMessage({
				chatId: groupId,
				content: "ℹ️ Não há dados de pesca para este grupo."
			});

		const numPlayers = stats.length;

		await database.dbRun(dbName, "DELETE FROM fishing_group_stats WHERE group_id = ?", [groupId]);

		return new ReturnMessage({
			chatId: message.group,
			content: `✅ Dados de pesca resetados com sucesso!\n\n${numPlayers} jogadores tiveram seus dados de pesca neste grupo apagados.`
		});
	} catch (error) {
		logger.error("Erro ao resetar dados de pesca:", error);
		return new ReturnMessage({ chatId: message.group, content: "❌ Erro ao resetar dados." });
	}
}

const commands = [
	new Command({
		name: "pescar",
		description: "Pesque um peixe",
		category: "jogos",
		cooldown: 20,
		reactions: { before: "🎣", after: "🐟", error: "❌" },
		method: fishCommand
	}),
	new Command({
		name: "pesca",
		hidden: true,
		description: "Pesque um peixe",
		category: "jogos",
		cooldown: 20,
		reactions: { before: "🎣", after: "🐟", error: "❌" },
		method: fishCommand
	}),
	new Command({
		name: "meus-pescados",
		description: "Ficha do Pescador",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🐠", error: "❌" },
		method: fishingDataCommand
	}),
	new Command({
		name: "pesca-dados",
		hidden: true,
		description: "Ficha do Pescador",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🐠", error: "❌" },
		method: fishingDataCommand
	}),
	new Command({
		name: "pesca-ficha",
		description: "Ficha do Pescador",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🐠", error: "❌" },
		method: fishingDataCommand
	}),
	new Command({
		name: "pesca-ranking",
		description: "Mostra o ranking de pescaria do grupo atual",
		category: "jogos",
		group: "pescrank",
		cooldown: 20,
		reactions: { after: "🏆", error: "❌" },
		method: fishingRankingCommand
	}),
	new Command({
		name: "pescados",
		hidden: true,
		description: "Mostra o ranking de pescaria do grupo atual",
		category: "jogos",
		group: "pescrank",
		cooldown: 20,
		reactions: { after: "🐋", error: "❌" },
		method: fishingRankingCommand
	}),
	new Command({
		name: "pesca-info",
		description: "Informações do jogo",
		category: "jogos",
		cooldown: 60,
		reactions: { after: "📕", error: "❌" },
		method: fishingInfoCommand
	}),
	new Command({
		name: "pesca-reset",
		description: "Reseta os dados de pesca para o grupo atual",
		category: "jogos",
		adminOnly: true,
		cooldown: 20,
		reactions: { before: process.env.LOADING_EMOJI ?? "⌛️", after: "✅", error: "❌" },
		method: resetFishingDataCommand
	}),
	new Command({
		name: "pesca-lendas",
		description: "Mostra os peixes lendários que foram pescados",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🐉", error: "❌" },
		method: legendaryFishCommand
	}),
	new Command({
		name: "pesca-peixes",
		description: "Lista todos os tipos de peixes disponíveis",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "📋", error: "❌" },
		method: listFishTypesCommand
	}),
	new Command({
		name: "pesca-iscas",
		description: "Ficha do Pescador",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🐛", error: "❌" },
		method: fishingDataCommand
	}),
	new Command({
		name: "pesca-abandonar",
		description: "Limpa seu inventário de peixes após confirmação",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🗑️", error: "❌" },
		method: abandonFishCommand
	}),
	new Command({
		name: "pesca-rede",
		description: "Pescaria em lote utilizando rede",
		category: "jogos",
		cooldown: 20,
		reactions: { before: "🕸️", after: "🐟", error: "❌" },
		method: netFishCommand
	}),
	new Command({
		name: "pescarede",
		hidden: true,
		description: "Pescaria em lote utilizando rede",
		category: "jogos",
		cooldown: 20,
		reactions: { before: "🕸️", after: "🐟", error: "❌" },
		method: netFishCommand
	}),
	new Command({
		name: "rede",
		hidden: true,
		description: "Pescaria em lote utilizando rede",
		category: "jogos",
		cooldown: 20,
		reactions: { before: "🕸️", after: "🐟", error: "❌" },
		method: netFishCommand
	}),
	new Command({
		name: "abandonar-pesca",
		hidden: true,
		description: "Limpa seu inventário de peixes após confirmação",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🗑️", error: "❌" },
		method: abandonFishCommand
	}),
	new Command({
		name: "psc-addBaits",
		description: "Add Iscas",
		category: "jogos",
		adminOnly: true,
		hidden: true,
		cooldown: 20,
		reactions: { after: "➕", error: "❌" },
		method: addBaitsCmd
	}),
	new Command({
		name: "psc-addBuff",
		description: "Add Buff",
		category: "jogos",
		adminOnly: true,
		hidden: true,
		cooldown: 20,
		reactions: { after: "➕", error: "❌" },
		method: addBuffCmd
	}),
	new Command({
		name: "psc-addDebuff",
		description: "Add Debuff",
		category: "jogos",
		adminOnly: true,
		hidden: true,
		cooldown: 20,
		reactions: { after: "➖", error: "❌" },
		method: addDebuffCmd
	}),
	new Command({
		name: "psc-addFish",
		description: "Add Fish",
		category: "jogos",
		adminOnly: true,
		hidden: true,
		cooldown: 20,
		reactions: { after: "🐟", error: "❌" },
		method: addFishCmd
	}),
	new Command({
		name: "pesca-global",
		description: "Fatores globais de pesca",
		category: "jogos",
		hidden: true,
		adminOnly: true,
		cooldown: 20,
		reactions: { after: "🌍", error: "❌" },
		method: globalFactorsCommand
	}),
	new Command({
		name: "peixe-bloquear",
		description: "Bloqueia um peixe por nome (ou nome e peso) contra venda no banco",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🔒", error: "❌" },
		method: lockFishCommand
	}),
	new Command({
		name: "bloquear-peixe",
		hidden: true,
		description: "Bloqueia um peixe contra venda no banco",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🔒", error: "❌" },
		method: lockFishCommand
	}),
	new Command({
		name: "pesca-bloquear",
		hidden: true,
		description: "Bloqueia um peixe contra venda no banco",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🔒", error: "❌" },
		method: lockFishCommand
	}),
	new Command({
		name: "peixe-desbloquear",
		description: "Desbloqueia um peixe por nome (ou nome e peso) permitindo a venda no banco",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🔓", error: "❌" },
		method: unlockFishCommand
	}),
	new Command({
		name: "desbloquear-peixe",
		hidden: true,
		description: "Desbloqueia um peixe permitindo a venda no banco",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🔓", error: "❌" },
		method: unlockFishCommand
	}),
	new Command({
		name: "pesca-desbloquear",
		hidden: true,
		description: "Desbloqueia um peixe permitindo a venda no banco",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🔓", error: "❌" },
		method: unlockFishCommand
	})
];

// Stub
function saveSync() {}

const helper = {
	about: "Jogo de pescaria completo com iscas, varas, peixes lendários, inventário e rankings",
	implementation:
		"Sistema de probabilidades por bioma e horário, loja de equipamentos, buffs, persistência SQLite e comércio de peixes",
	tags: "pesca,pescaria,peixe,iscas,game,ranking,inventario,rpg",
	cmds: [
		{
			cmd: "!pescar",
			desc: "Lança a linha na água para pescar peixes, itens ou tesouros",
			usage: ["!pescar"],
			category: "jogos"
		},
		{
			cmd: "!pesca-rede [iscas]",
			desc: "Lança uma rede de pesca para capturar criaturas em lote gastando múltiplas iscas",
			usage: ["!pesca-rede", "!pesca-rede 10"],
			category: "jogos"
		},
		{
			cmd: "!pesca-iscas",
			desc: "Exibe seu inventário de iscas e opções de compra/coleta",
			usage: ["!pesca-iscas"],
			category: "jogos"
		},
		{
			cmd: "!pesca-ranking",
			desc: "Exibe os melhores pescadores do grupo por pontuação ou peixes lendários",
			usage: ["!pesca-ranking"],
			category: "jogos"
		},
		{
			cmd: "!pescados",
			desc: "Lista os peixes que você já pescou e seu histórico de capturas",
			usage: ["!pescados"],
			category: "jogos"
		},
		{
			cmd: "!pesca-info",
			desc: "Mostra informações, guia de varas, iscas e biomas da pescaria",
			usage: ["!pesca-info"],
			category: "jogos"
		},
		{
			cmd: "!pesca-lendas",
			desc: "Exibe o livro de peixes lendários capturados",
			usage: ["!pesca-lendas"],
			category: "jogos"
		},
		{
			cmd: "!pesca-reset",
			desc: "Reseta os dados de pescaria do grupo (Apenas Administradores)",
			usage: ["!pesca-reset"],
			category: "jogos"
		},
		{
			cmd: "!pesca-abandonar",
			desc: "Limpa seu inventário de peixes após confirmação",
			usage: ["!pesca-abandonar"],
			category: "jogos"
		}
	]
};

/**
 * Obtém o ranking semanal de pesca para o resumo semanal
 * @param {number} sinceMs
 * @returns {Promise<Array<Object>>}
 */
async function getWeeklyFishingStats(sinceMs) {
	try {
		const rows = await database.dbAll(
			dbName,
			`SELECT i.user_id,
			        COALESCE(u.name, 'Pescador') as user_name,
			        COUNT(*) as total_catches,
			        SUM(i.weight) as total_weight
			 FROM fishing_inventory i
			 LEFT JOIN fishing_users u ON i.user_id = u.user_id
			 WHERE i.timestamp >= ?
			   AND i.user_id NOT LIKE 'user_%'
			   AND i.user_id NOT IN ('user1', 'user2', '5511999999999@s.whatsapp.net', 'test_abandonar_user')
			 GROUP BY i.user_id
			 ORDER BY (SUM(i.weight) + (COUNT(*) * 5)) DESC
			 LIMIT 10`,
			[sinceMs]
		);
		const biggestRow = await database.dbGet(
			dbName,
			`SELECT i.user_id,
			        COALESCE(u.name, 'Pescador') as user_name,
			        i.fish_name,
			        i.weight
			 FROM fishing_inventory i
			 LEFT JOIN fishing_users u ON i.user_id = u.user_id
			 WHERE i.timestamp >= ?
			   AND i.user_id NOT LIKE 'user_%'
			   AND i.user_id NOT IN ('user1', 'user2', '5511999999999@s.whatsapp.net', 'test_abandonar_user')
			 ORDER BY i.weight DESC
			 LIMIT 1`,
			[sinceMs]
		);
		const result = (rows || []).map((r) => {
			const catches = Number(r.total_catches) || 0;
			const weight = Number(r.total_weight) || 0;
			return {
				user_id: r.user_id,
				user_name: r.user_name || "Pescador",
				total_catches: catches,
				total_weight: weight,
				score: Number((weight + catches * 5).toFixed(2))
			};
		});
		if (biggestRow && biggestRow.weight) {
			result.biggestCatch = {
				user_name: biggestRow.user_name || "Pescador",
				fish_name: biggestRow.fish_name || "Peixe",
				weight: Number(biggestRow.weight) || 0
			};
		}
		return result;
	} catch (error) {
		logger.error("Erro ao buscar estatísticas semanais de pesca:", error);
		return [];
	}
}

/**
 * Retorna as informações de iscas e limites do usuário com regeneração aplicada
 * @param {string} userId
 * @returns {Promise<{baits: number, maxBaits: number}>}
 */
async function getUserBaitsInfo(userId) {
	userId = `${userId}`.replace(/\D/g, "");
	let userData = await getUserData(userId);
	if (!userData) {
		return { baits: MAX_BAITS, maxBaits: MAX_BAITS };
	}
	userData = regenerateBaits(userData);
	await saveUserData(userData);
	const maxBaits = getMaxBaits(userData);
	return { baits: userData.baits ?? maxBaits, maxBaits };
}

module.exports = {
	helper,
	commands,
	forceSaveFishingData: saveSync,
	addBaits,
	addBuff,
	applyBuffs,
	UPGRADES,
	RARE_FISH,
	fishingCooldowns,
	getUserData,
	saveUserData,
	getUserBaitsInfo,
	getMaxBaits,
	getMaxInventory,
	generateRareFishImage,
	getWeeklyFishingStats,
	getNetBaitSuggestion,
	getBaitCountdownSuffix,
	formatRemainingTime,
	transferFish,
	transferBuff,
	checkBuffTransferCapacity,
	removeBuff,
	INVENTORY_HARD_CAP,
	BAITS_HARD_CAP,
	CAP_OVERFLOW_RUNAS,
	formatRunas,
	getLegendaryChanceFactor,
	isLegendaryBoostActive,
	getLegendaryBoostStart,
	getAllFishingUserIds,
	applyItemEffect,
	clearInventory,
	checkRandomItem,
	getFishingCurrencyRange
};

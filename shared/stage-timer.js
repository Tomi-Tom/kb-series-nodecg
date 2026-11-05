// Stage Timer : minuteur des écrans de production (jamais à l'antenne). Logique commune au serveur, au panneau et à l'écran.
// UMD : window.KBStage dans les pages (<script src="../shared/stage-timer.js"></script>), require('../shared/stage-timer.js') côté serveur.
//
//   KBStage.MODES        [[id, libellé]] : timer (durée), countdown (jusqu'à une heure), countup (chrono)
//   KBStage.TITLE_SIZES, TITLE_COLORS, TITLE_ALIGNS   [[id, libellé]] : options du titre
//   KBStage.DEFAULT      valeur par défaut du replicant stageTimer
//   KBStage.DEFAULT_PRESETS  valeur par défaut du replicant stageTimerPresets
//   KBStage.normalize(v) valeur complète, même depuis une valeur ancienne ou vide
//   KBStage.apply(state, cmd, now) → nouvel état ; lève une Error (texte pour le panneau) si la commande est refusée
//   KBStage.timerView(state, now) → { text, ratio, level, idle, paused } : le temps en cours à l'instant now
//   KBStage.view(state, now)      → la même chose pour ce que l'écran affiche : l'heure actuelle si Global Time est actif
//   KBStage.syncClock(nodecg) → { now() } : heure du serveur vue depuis cette page
//
// Les heures (endsAt, startedAt) sont celles du serveur, en ms : chaque écran calcule son affichage seul, et un écran
// rechargé ou reconnecté retombe juste. Rien n'est écrit pendant que le temps passe : la synchro des deux régies reste calme.
(function (root) {
	const KBStage = {};
	const MAX_MS = 24 * 3600 * 1000;
	const MAX_SEC = 24 * 3600;

	KBStage.MODES = [['timer', 'Minuteur'], ['countdown', 'Jusqu\'à une heure'], ['countup', 'Chrono']];
	const MODE_IDS = KBStage.MODES.map(([id]) => id);
	KBStage.TITLE_SIZES = [['s', 'Petit'], ['m', 'Moyen'], ['l', 'Grand']];
	KBStage.TITLE_COLORS = [['gold', 'Or'], ['white', 'Blanc'], ['blue', 'Bleu'], ['tone', 'Suit le temps (orange, rouge)']];
	KBStage.TITLE_ALIGNS = [['left', 'Gauche'], ['center', 'Centre'], ['right', 'Droite']];

	KBStage.DEFAULT = {
		mode: 'timer',
		status: 'idle',        // idle | running | paused
		title: { text: '', visible: true, size: 'm', color: 'gold', align: 'center' },
		globalTime: false,     // les écrans montrent l'heure actuelle ; le temps en cours continue sans être affiché
		presetId: '',          // preset lancé (surligné dans la liste du panneau)
		durationMs: 600000,    // timer : durée ; countup : limite (0 = aucune)
		totalMs: 600000,       // 100 % de la barre pour le décompte en cours
		endsAt: 0,             // timer, countdown en cours
		startedAt: 0,          // countup en cours
		heldMs: 0,             // en pause : temps restant (timer) ou écoulé (countup)
		warnSec: 120,          // passe à l'orange à ce temps restant
		dangerSec: 30,         // passe au rouge à ce temps restant
	};

	// Identifiants fixes : deux régies qui démarrent chacune avec cette liste ne se voient aucune différence à synchroniser.
	// Chrono pour ce qui n'a pas de durée prévue : on veut savoir depuis combien de temps ça dure.
	const preset = (id, name, mode, minutes) => ({ id, name, useTitle: true, mode, durationMs: minutes * 60000 });
	KBStage.DEFAULT_PRESETS = [
		preset('next-game', 'Next Game In', 'timer', 15),
		preset('player-entrance', 'Player Entrance', 'timer', 3),
		preset('normal-observing', 'Normal Observing', 'countup', 0),
		preset('tech-pause', 'Tech Pause', 'countup', 0),
		preset('tactical-timeout', 'Tactical Timeout', 'timer', 1),
		preset('map-break', 'Map Break', 'timer', 5),
		preset('interview', 'Interview', 'timer', 3),
		preset('analyst-desk', 'Analyst Desk', 'timer', 10),
	];

	KBStage.normalize = (v) => {
		const from = v && typeof v === 'object' ? v : {};
		const s = {};
		for (const [k, def] of Object.entries(KBStage.DEFAULT)) s[k] = from[k] === undefined ? def : from[k];
		s.title = { ...KBStage.DEFAULT.title, ...(s.title && typeof s.title === 'object' ? s.title : {}) };
		if (!MODE_IDS.includes(s.mode)) s.mode = KBStage.DEFAULT.mode;
		return s;
	};

	const seconds = (v, def) => {
		const n = Math.round(+v);
		return Number.isFinite(n) && n >= 0 ? Math.min(n, MAX_SEC) : def;
	};
	// Réglages modifiables à tout moment. Le rouge ne peut pas arriver avant l'orange : le seuil modifié garde sa valeur, l'autre s'y adapte.
	const pick = (list, v, def) => (list.some(([id]) => id === v) ? v : def);
	const title = (t, c) => (!c || typeof c !== 'object' ? t : {
		text: c.text === undefined ? t.text : String(c.text ?? '').trim().slice(0, 80),
		visible: c.visible === undefined ? t.visible : !!c.visible,
		size: pick(KBStage.TITLE_SIZES, c.size, t.size),
		color: pick(KBStage.TITLE_COLORS, c.color, t.color),
		align: pick(KBStage.TITLE_ALIGNS, c.align, t.align),
	});
	const settings = (s, cmd) => {
		let warnSec = cmd.warnSec === undefined ? s.warnSec : seconds(cmd.warnSec, s.warnSec);
		let dangerSec = cmd.dangerSec === undefined ? s.dangerSec : seconds(cmd.dangerSec, s.dangerSec);
		if (dangerSec > warnSec) {
			if (cmd.dangerSec === undefined) dangerSec = warnSec;
			else warnSec = dangerSec;
		}
		return { title: title(s.title, cmd.title), warnSec, dangerSec };
	};
	const inRange = (ms) => Number.isFinite(ms) && ms >= 1000 && ms <= MAX_MS;

	function start(s, cmd, now) {
		const mode = cmd.mode === undefined ? s.mode : cmd.mode;
		if (!MODE_IDS.includes(mode)) throw new Error('Mode inconnu');
		// Lancer un temps, c'est vouloir le voir : Global Time se coupe
		const base = { ...s, ...settings(s, cmd), mode, status: 'running', globalTime: false, presetId: String(cmd.presetId || ''), endsAt: 0, startedAt: 0, heldMs: 0 };
		if (mode === 'timer') {
			const d = cmd.durationMs === undefined ? s.durationMs : Math.round(+cmd.durationMs);
			if (!inRange(d)) throw new Error('Durée invalide : entre 1 seconde et 24 heures');
			return { ...base, durationMs: d, totalMs: d, endsAt: now + d };
		}
		if (mode === 'countdown') {
			const left = Math.round(+cmd.targetAt) - now;
			if (!inRange(left)) throw new Error('Heure cible invalide : elle doit être dans les 24 prochaines heures');
			return { ...base, totalMs: left, endsAt: now + left };
		}
		const d = cmd.durationMs === undefined ? 0 : Math.round(+cmd.durationMs);
		if (d !== 0 && !inRange(d)) throw new Error('Limite invalide : 0 (aucune) ou jusqu\'à 24 heures');
		return { ...base, durationMs: d, totalMs: d, startedAt: now };
	}

	function adjust(s, deltaMs, now) {
		const d = Math.round(+deltaMs);
		if (!Number.isFinite(d) || !d) throw new Error('Ajustement invalide');
		if (s.status === 'idle') throw new Error('Rien à ajuster : aucun temps en cours');
		if (s.mode === 'countup') {
			const elapsed = s.status === 'paused' ? s.heldMs : now - s.startedAt;
			const next = Math.max(0, elapsed + d);
			return s.status === 'paused' ? { ...s, heldMs: next } : { ...s, startedAt: now - next };
		}
		const left = s.status === 'paused' ? s.heldMs : s.endsAt - now;
		// Retirer du temps s'arrête à zéro : ne fait jamais sauter le décompte loin dans le dépassement
		const next = d < 0 && left + d < 0 ? Math.min(left, 0) : left + d;
		const totalMs = Math.max(1000, s.totalMs + d);
		return s.status === 'paused' ? { ...s, totalMs, heldMs: next } : { ...s, totalMs, endsAt: now + next };
	}

	KBStage.apply = (state, cmd, now) => {
		const s = KBStage.normalize(state);
		switch (cmd && cmd.action) {
			case 'start': return start(s, cmd, now);
			case 'update': return { ...s, ...settings(s, cmd), globalTime: cmd.globalTime === undefined ? s.globalTime : !!cmd.globalTime };
			case 'reset': return { ...s, status: 'idle', presetId: '', endsAt: 0, startedAt: 0, heldMs: 0 };
			case 'adjust': return adjust(s, cmd.deltaMs, now);
			case 'pause':
				if (s.status !== 'running' || s.mode === 'countdown') throw new Error('Pause impossible dans cet état');
				return s.mode === 'timer'
					? { ...s, status: 'paused', endsAt: 0, heldMs: s.endsAt - now }
					: { ...s, status: 'paused', startedAt: 0, heldMs: Math.max(0, now - s.startedAt) };
			case 'resume':
				if (s.status !== 'paused') throw new Error('Rien à reprendre');
				return s.mode === 'timer'
					? { ...s, status: 'running', heldMs: 0, endsAt: now + s.heldMs }
					: { ...s, status: 'running', heldMs: 0, startedAt: now - s.heldMs };
		}
		throw new Error('Commande inconnue');
	};

	const pad = (x) => String(x).padStart(2, '0');
	const hms = (sec) => {
		const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), r = sec % 60;
		return h ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
	};

	// level : normal | warn (orange) | danger (rouge) | over (zéro atteint ou dépassé)
	// ratio : part restante de la barre (0 à 1), null = pas de barre (chrono sans limite, heure actuelle)
	KBStage.timerView = (state, now) => {
		const s = KBStage.normalize(state);
		const idle = s.status === 'idle', paused = s.status === 'paused';
		let text, left = null, total = idle ? s.durationMs : s.totalMs;
		if (s.mode === 'countup') {
			const elapsed = idle ? 0 : paused ? s.heldMs : Math.max(0, now - s.startedAt);
			text = hms(Math.floor(elapsed / 1000));
			if (s.durationMs > 0) { left = s.durationMs - elapsed; total = s.durationMs; }
		} else if (idle && s.mode === 'countdown') {
			text = '--:--';
		} else {
			left = idle ? s.durationMs : paused ? s.heldMs : s.endsAt - now;
			// Arrondi au-dessus avant zéro : « 10:00 » au départ, « 00:00 » seulement à la fin ; ensuite, le dépassement
			text = left >= 0 ? hms(Math.ceil(left / 1000)) : '+' + hms(Math.floor(-left / 1000));
		}
		const ratio = left === null || !total ? null : Math.min(1, Math.max(0, left / total));
		let level = 'normal';
		if (left !== null && !idle) {
			const sec = Math.ceil(left / 1000);   // même arrondi que le texte : la couleur change quand le chiffre l'annonce
			level = left <= 0 ? 'over' : sec <= s.dangerSec ? 'danger' : sec <= s.warnSec ? 'warn' : 'normal';
		}
		return { text, ratio, level, idle, paused };
	};

	KBStage.view = (state, now) => {
		if (!KBStage.normalize(state).globalTime) return KBStage.timerView(state, now);
		const d = new Date(now);   // heure locale de l'écran, avec l'horloge corrigée
		return { text: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`, ratio: null, level: 'normal', idle: false, paused: false };
	};

	// Écart avec l'horloge du serveur : les écrans peuvent tourner sur des PC mal réglés et doivent quand même afficher la même chose.
	// Garde la mesure au trajet le plus court parmi les dernières : c'est la moins faussée par le réseau.
	KBStage.syncClock = (nodecg) => {
		let offset = 0, samples = [];
		const measure = () => {
			const t0 = Date.now();
			nodecg.sendMessage('stageTimer:now').then((r) => {
				const t1 = Date.now();
				samples = [...samples.slice(-4), { rtt: t1 - t0, offset: r.now - (t0 + t1) / 2 }];
				offset = samples.reduce((best, x) => (x.rtt < best.rtt ? x : best)).offset;
			}).catch(() => {});
		};
		[0, 500, 1500].forEach((ms) => setTimeout(measure, ms));
		setInterval(measure, 30000);
		return { now: () => Date.now() + offset };
	};

	if (typeof module !== 'undefined' && module.exports) module.exports = KBStage;
	else root.KBStage = KBStage;
})(typeof window !== 'undefined' ? window : globalThis);

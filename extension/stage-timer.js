// Stage Timer : minuteur des écrans de production (graphics/stage-timer.html). Toutes les commandes passent par le serveur :
// les heures écrites dans le replicant sont celles de son horloge, quel que soit le PC de l'opérateur.
// Replicants : stageTimer (défaut : shared/stage-timer.js, KBStage.DEFAULT), stageTimerPresets (liste écrite par le panneau)
// Messages : 'stageTimer:command' { action, … } (voir KBStage.apply) → { status } ; 'stageTimer:now' → { now } (heure du serveur, ms)
const KBStage = require('../shared/stage-timer.js');

module.exports = function (nodecg, listen) {
	const rep = nodecg.Replicant('stageTimer', { defaultValue: KBStage.normalize() });
	nodecg.Replicant('stageTimerPresets', { defaultValue: JSON.parse(JSON.stringify(KBStage.DEFAULT_PRESETS)) });
	// Une valeur ancienne est complétée au démarrage
	rep.value = KBStage.normalize(rep.value);

	listen('stageTimer:command', (cmd) => {
		const next = KBStage.apply(rep.value, cmd, Date.now());
		rep.value = next;
		return { status: next.status };
	});
	listen('stageTimer:now', () => ({ now: Date.now() }));
};

// Changement du code secret d'un compte.
//
// Historique : le code secret sert AUSSI d'identifiant proprietaire stocke en base dans de
// nombreuses collections. Changer de code impose donc de reecrire toutes ces references.
//
// Ordre choisi (pour qu'un echec partiel ne verrouille jamais l'utilisateur dehors) :
//   1. User mis a jour EN PREMIER, de facon atomique et conditionnelle (filtre sur l'ancien code) :
//      secretCode = nouveau code, pendingCodeMigration = { from, to, startedAt }, jetons revoques.
//      -> le nouveau code fonctionne immediatement et l'ancien (potentiellement divulgue) est mort.
//   2. Reecriture des references old -> new collection par collection (updateMany idempotents).
//      Pendant cette fenetre le cache d'identite garde un alias old -> id public, donc les emissions
//      ne perdent pas le proprietaire.
//   3. pendingCodeMigration supprime une fois TOUTES les collections migrees.
// Si l'etape 2 echoue (coupure Mongo, crash), le marqueur reste en base : la migration est reprise
// a la prochaine connexion de l'utilisateur et au demarrage du serveur (resumePendingMigrations).
// Le cas inverse (donnees d'abord, User ensuite) laisserait, en cas d'echec, des donnees pointant
// vers un code que personne ne possede et l'utilisateur sans ses personnages.

const NEW_CODE_MIN = 4;
const NEW_CODE_MAX = 64;

// Toutes les references au code proprietaire stockees en base : { model, field, arrayPath? }
// arrayPath : tableau de sous-documents (ex. Post.comments[].ownerId), mis a jour via arrayFilters.
const OWNER_CODE_REFERENCES = [
	{ model: 'Character', field: 'ownerId' },
	{ model: 'Post', field: 'ownerId' },
	{ model: 'Post', arrayPath: 'comments', field: 'ownerId' },
	{ model: 'Message', field: 'ownerId' },
	{ model: 'Message', field: 'targetOwnerId' },
	{ model: 'MessageArchive', field: 'ownerId' },
	{ model: 'MessageArchive', field: 'targetOwnerId' },
	{ model: 'Notification', field: 'targetOwnerId' },
	{ model: 'OmbraMessage', field: 'ownerId' },
	{ model: 'Room', field: 'creatorId' },
	{ model: 'AdminLog', field: 'actorUserId' }
];

function validateNewCode(newCode) {
	if (typeof newCode !== 'string') return 'Nouveau code invalide.';
	if (newCode !== newCode.trim()) return 'Le code ne doit pas commencer ni finir par un espace.';
	if (newCode.length < NEW_CODE_MIN || newCode.length > NEW_CODE_MAX) return `Le code doit contenir entre ${NEW_CODE_MIN} et ${NEW_CODE_MAX} caractères.`;
	if (/[\u0000-\u001f\u007f]/.test(newCode)) return 'Le code contient des caractères interdits.';
	return null;
}

// Reecrit toutes les references `from` -> `to`. Idempotent : peut etre relance sans risque.
async function migrateOwnerCode(models, from, to) {
	if (typeof from !== 'string' || !from || typeof to !== 'string' || !to || from === to) return {};
	const counts = {};
	for (const ref of OWNER_CODE_REFERENCES) {
		const Model = models[ref.model];
		if (!Model || typeof Model.updateMany !== 'function') continue;
		let result;
		if (ref.arrayPath) {
			result = await Model.updateMany(
				{ [`${ref.arrayPath}.${ref.field}`]: from },
				{ $set: { [`${ref.arrayPath}.$[item].${ref.field}`]: to } },
				{ arrayFilters: [{ [`item.${ref.field}`]: from }] }
			);
		} else {
			result = await Model.updateMany({ [ref.field]: from }, { $set: { [ref.field]: to } });
		}
		const key = ref.arrayPath ? `${ref.model}.${ref.arrayPath}.${ref.field}` : `${ref.model}.${ref.field}`;
		counts[key] = (result && (result.modifiedCount ?? result.nModified)) || 0;
	}
	return counts;
}

// Termine la migration en attente d'un utilisateur (si presente). Retourne true si plus rien n'est en attente.
async function finishPendingMigration(models, identity, user) {
	const pending = user && user.pendingCodeMigration;
	if (!pending || !pending.from || !pending.to) return true;
	// Le code a ete rechange depuis : on migre quand meme vers le code actuel
	const target = user.secretCode || pending.to;
	await migrateOwnerCode(models, pending.from, target);
	if (pending.to !== target) await migrateOwnerCode(models, pending.to, target);
	await models.User.updateOne({ _id: user._id, 'pendingCodeMigration.from': pending.from }, { $unset: { pendingCodeMigration: 1 } });
	user.pendingCodeMigration = undefined;
	if (identity) identity.remember({ _id: user._id, secretCode: user.secretCode });
	return true;
}

async function resumePendingMigrations(models, identity) {
	const users = await models.User.find({ 'pendingCodeMigration.from': { $exists: true } }).select('_id secretCode pendingCodeMigration');
	for (const user of users || []) {
		try {
			await finishPendingMigration(models, identity, user);
			console.log(`[secret-code] migration reprise pour l'utilisateur ${user._id}`);
		} catch (error) {
			console.error(`[secret-code] reprise impossible pour ${user._id}:`, error && error.message);
		}
	}
}

module.exports = {
	NEW_CODE_MIN,
	NEW_CODE_MAX,
	OWNER_CODE_REFERENCES,
	validateNewCode,
	migrateOwnerCode,
	finishPendingMigration,
	resumePendingMigrations
};

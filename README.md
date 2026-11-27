# Cosmos

Application de jeu de rôle en temps réel (chat, feed, presse, carte, bourse, wiki, diplomatie).

- **Backend** : Node.js, Express, Socket.IO, MongoDB (Mongoose) — `backend/`
- **Frontend** : HTML/CSS/JS sans build — `frontend/`

## Lancer en local

```bash
npm install
MONGO_URI="mongodb://localhost:27017/cosmos" ADMIN_CODE="un-code-secret" npm start
# puis http://localhost:3000
```

## Variables d'environnement

| Variable | Rôle |
| --- | --- |
| `MONGO_URI` | Chaîne de connexion MongoDB (obligatoire) |
| `ADMIN_CODE` | Code d'élévation admin. **À définir en prod** (sinon valeur par défaut non sûre) |
| `FRONTEND_URL` | Origine autorisée pour Socket.IO quand le front est servi séparément |
| `BACKEND_URL` | (build du front statique) URL du backend, écrite dans `render-config.js` |
| `MESSAGE_ARCHIVE_AFTER_DAYS` | Âge avant archivage des messages (défaut 45) |

## Déploiement

`render.yaml` décrit deux services Render : l'API (`cosmos-api`) et le front statique (`cosmos-front`, `npm run build:frontend`).

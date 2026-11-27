Application de partage de dépenses + calculateur de pourboires.
Lancer avec Node.js : node server.js puis ouvrir http://localhost:3000
Les données de partage sont enregistrées dans le navigateur (localStorage).
Connexion : l'application est protégée par identifiant + mot de passe.
Au premier lancement, créez le compte administrateur (nom, identifiant, mot de passe de 8 caractères minimum).
L'administrateur ajoute ensuite les comptes des serveurs. Le pourboire enregistré est toujours attribué au serveur connecté.
Le bandeau en haut affiche le meilleur pourboire du mois.

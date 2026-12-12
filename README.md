<p align="center">
  <img src="./packages/ui-tokens/assets/zeyluna-logo.svg" alt="Zeyluna" width="180">
</p>

# Zeyluna

> **Votre infrastructure. Vos modèles. Votre intelligence.**

Zeyluna est une application open source d'agents IA pour ordinateur, que vous
installez et contrôlez vous-même. Chaque agent a son rôle, sa mémoire, ses
routines, ses applications connectées et son ordinateur de travail. Vous
choisissez les modèles, vous gardez vos clés et vos données restent sous votre
contrôle.

## Ce que Zeyluna fait

- **Agents et routines** : des bots avec un métier, une mémoire, des routines
  planifiées, des pages et des applications connectées.
- **Ordinateur d'agent** : navigateur, terminal et fichiers, sous votre
  surveillance, avec approbations.
- **Vos modèles, vos clés** : NVIDIA, OpenAI, Anthropic, DeepSeek, Mistral,
  Google Gemini, Qwen, xAI, Cohere, Groq, Together, Fireworks et OpenRouter.
  Plusieurs clés par fournisseur, limites de requêtes et de tokens, quotas,
  concurrence, pools de clés et usage visibles.
- **Modèles sur votre ordinateur** : connectez Ollama, vLLM ou llama.cpp.
  Les poids restent et tournent sur votre machine ; Zeyluna fournit la
  connexion. Aucune bascule silencieuse d'un modèle local vers un fournisseur
  distant payant.

Le développement actuel se concentre sur l'application ordinateur. Il n'y a
pas encore d'application Zeyluna sur l'App Store ni sur Google Play.

## Installation

Installez l'application
desktop ou la pile auto-hébergée Docker Compose décrite dans
[`docs/self-host.md`](./docs/self-host.md), avec les fichiers de
[`infra/compose/`](./infra/compose/).

Au premier lancement, **« Cet ordinateur » est le choix par défaut** :
Zeyluna s'installe et fonctionne sur votre machine, sans service hébergé
contacté sans votre choix explicite.

La configuration détaillée est documentée dans
[`docs/self-host-configuration.md`](./docs/self-host-configuration.md).
Ne publiez jamais votre fichier `.env` ni vos clés API : seuls les fichiers
d'exemple sont destinés au dépôt.

## Open source et origine

Zeyluna est distribué sous licence **Apache-2.0**. Voir
[`LICENSE`](./LICENSE) et [`NOTICE`](./NOTICE).

Zeyluna est basé sur [Rakazo](https://github.com/elie222/rakazo)
(Apache-2.0), transformé : nom, logo, textes, fournisseurs/clés API et
modèles locaux. Merci au projet d'origine.

## État du projet

Version de développement. L'installation complète et les appels réels aux
fournisseurs n'ont pas encore été validés de bout en bout sur une machine
utilisateur. Par prudence, n'exposez pas cette version sur Internet public
et ne lui confiez pas de données sensibles.

## Sécurité

Voir [`SECURITY.md`](./SECURITY.md). N'ouvrez pas d'issue publique contenant
une clé API, un mot de passe, un jeton ou des données personnelles.

## Contact

Questions et signalements : [issues du dépôt](https://github.com/lorenzocadet002-sketch/zeyluna/issues).
Pour une vulnérabilité, voir [`SECURITY.md`](./SECURITY.md).

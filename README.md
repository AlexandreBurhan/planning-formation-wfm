# Planning formation WFM

Application web Google Apps Script qui planifie les formations d'un centre de relation client sans vider les équipes : les managers demandent, le WFM valide un planning calculé, le demandeur accepte ou refuse par email.

> Version nettoyée : identifiants, sites, activités, noms et adresses sont des exemples. À remplacer avant usage, voir « Configuration ».

## Fonctions
- **Demande** : participants choisis dans la liste des effectifs, type, durée, taille de groupe, période, jours et horaires souhaités, avec une estimation du planning en direct.
- **Proposition** : calcul des groupes et des créneaux en limitant les absences simultanées par activité. Le WFM ajuste, impose des jours par équipe, valide ou refuse.
- **Confirmation** : lien à jeton envoyé par email. Le demandeur accepte (invitations Google Agenda) ou demande un ajustement.
- **Fil des propositions** : chaque créneau proposé, refusé, confirmé ou déplacé est conservé avec son auteur et son message.
- **Calendrier** : glisser-déposer d'une séance, avec ou sans accord du demandeur ; séances manuelles ; déclarations des team leaders.
- **Tableau de bord** : heures et personnes formées, par site et par activité.
- **Notifications** : email, et Slack si un webhook est renseigné.

## Fichiers
| Fichier | Rôle |
|---|---|
| `src/Code.gs` | Import quotidien des effectifs, synchronisation du formulaire |
| `src/WebAppPlanning.gs` | Serveur : accès, moteur de planification, emails, Slack, agenda |
| `src/Admin.html` | Écran WFM (`?page=admin`) |
| `src/Index.html` | Écran de demande des managers |
| `src/Confirm.html` | Réponse du demandeur (`?page=confirm`, lien à jeton) |
| `src/TeamLead.html` | Déclarations des team leaders (`?page=tl`) |
| `src/Dashboard.html`, `CalendarCore.html`, `DataCache.html`, `Theme.html`, `Brand.html` | Parties communes aux écrans |
| `src/appsscript.json` | Manifeste |
| `tests/` | Tests du serveur, avec des services Google simulés |

## Configuration
| Où | Quoi |
|---|---|
| `Code.gs`, `CONFIG.SOURCE` | ID du classeur des effectifs, onglet et noms des colonnes |
| `Code.gs`, `CONFIG.SITES_ORDER` | Sites, dans l'ordre d'affichage |
| Propriété de script `WEBAPP_URL` (ou `WEBAPP_URL_PROD`) | URL `/exec` du déploiement, utilisée dans les liens des emails |
| Onglet `Paramètres` | Emails admin, format des adresses, ID de l'agenda, webhook Slack, horaires, plafonds d'absences. Créé avec ses valeurs par défaut au premier lancement |

Ne jamais écrire le webhook Slack dans le code : il se renseigne dans l'onglet `Paramètres`.

## Installation
1. Créer un classeur Google Sheets, puis un projet Apps Script lié à ce classeur, et y copier les fichiers de `src/`.
2. Renseigner `CONFIG`, puis lancer `auditData()` (contrôle, n'écrit rien) et `dailyUpdate()`.
3. Remplir l'onglet `Paramètres`. Mettre « Envoyer les invitations » sur `NON` pour tester sans toucher aux agendas.
4. Lancer `testSlack()` et `testCalendar()` si ces services sont utilisés.
5. Déployer en application web : exécution avec le compte du propriétaire, accès limité au domaine.
6. Lancer `installDailyPipeline()` pour planifier l'import quotidien.

## Tests
Sur macOS, sans dépendance :

```bash
sh tests/run.sh
```

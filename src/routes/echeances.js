const express = require('express');
const { requete, transactionAvecUtilisateur } = require('../db');
const { exigerConnexion, exigerRole } = require('../auth');
const { gererErreur } = require('../erreurs');
const { lirePagination, reponsePaginee } = require('../pagination');
const {
  actualiserStatutsEchus, completerTousLesEcheanciers, synchroniserProchaineEcheance,
} = require('../echeancier');
const { normaliserFeuilleCaisse } = require('../regles-contrat');
const { synchroniserResumePaiementsContrat } = require('../paiements');

const routeur = express.Router();
routeur.use(exigerConnexion);

const MODES_PAIEMENT = ['especes', 'cheque', 'virement', 'carte', 'autre'];
const TYPES_RELANCE = ['appel', 'sms', 'whatsapp', 'email', 'automatique'];

// Agenda des échéances (termes de prime + renouvellements), filtrable.
routeur.get('/', async (req, res) => {
  try {
    const { niveau, compagnie_nom: compagnieNom, type_echeance: typeEcheance, recherche } = req.query;
    const fenetre = req.query.fenetre ? parseInt(req.query.fenetre, 10) : null;
    const { page, limite, offset } = lirePagination(req);

    const conditions = ['1 = 1'];
    const parametres = [];

    if (fenetre !== null && !Number.isNaN(fenetre)) {
      parametres.push(fenetre);
      conditions.push(`jours_restants <= $${parametres.length}`);
    }
    if (niveau) {
      parametres.push(niveau);
      conditions.push(`niveau = $${parametres.length}`);
    }
    if (compagnieNom) {
      parametres.push(compagnieNom);
      conditions.push(`compagnie_nom = $${parametres.length}`);
    }
    if (typeEcheance) {
      parametres.push(typeEcheance);
      conditions.push(`type_echeance = $${parametres.length}`);
    }
    if (recherche) {
      parametres.push(`%${recherche}%`);
      conditions.push(`(client_nom ilike $${parametres.length} or numero_contrat ilike $${parametres.length})`);
    }

    parametres.push(limite, offset);
    const resultat = await requete(
      `select *, count(*) over() as total_elements from v_echeances
       where ${conditions.join(' and ')} and statut <> 'payee'
       order by date_echeance
       limit $${parametres.length - 1} offset $${parametres.length}`,
      parametres
    );

    res.json(reponsePaginee(resultat.rows, page, limite));
  } catch (erreur) {
    gererErreur(res, erreur, 'echeances.agenda');
  }
});

// Maintient tous les termes jusqu'à la date de fin des contrats RTR.
routeur.post('/completer', exigerRole('admin', 'agent'), async (req, res) => {
  try {
    const bilan = await transactionAvecUtilisateur(req.utilisateur.id, async (client) => ({
      modifications: await completerTousLesEcheanciers(client),
      statutsActualises: await actualiserStatutsEchus(client),
    }));
    res.json({ ok: true, ...bilan });
  } catch (erreur) {
    gererErreur(res, erreur, 'echeances.completion');
  }
});

// Encaissement total ou partiel. Le statut de l'échéance est recalculé par trigger.
routeur.post('/:id/paiements', exigerRole('admin', 'agent'), async (req, res) => {
  try {
    const {
      montant, modePaiement, reference, remarquePaiement, remarqueContrat, remarque, datePaiement,
      feuilleCaisse, commissionNette, dateFeuilleCaisse,
    } = req.body || {};

    if (!Number.isFinite(Number(montant)) || Number(montant) <= 0) {
      return res.status(400).json({ erreur: 'Le montant encaissé doit être supérieur à zéro.' });
    }
    if (!MODES_PAIEMENT.includes(modePaiement)) {
      return res.status(400).json({ erreur: 'Mode de paiement invalide.' });
    }
    const remarqueNormalisee = String(remarquePaiement ?? remarqueContrat ?? remarque ?? '').trim();
    if (remarqueNormalisee.length > 2000) {
      return res.status(400).json({ erreur: 'La remarque ne peut pas dépasser 2 000 caractères.' });
    }
    const caisse = normaliserFeuilleCaisse(feuilleCaisse, commissionNette, {
      montant, remarque: remarqueNormalisee,
    });

    const resultat = await transactionAvecUtilisateur(req.utilisateur.id, async (client) => {
      const echeance = await client.query(
        `select e.*, c.date_effet, c.fractionnement, c.prime_totale, c.com_brute,
                c.statut as contrat_statut, c.echeancier_personnalise
         from echeances e
         join contrats c on c.id = e.contrat_id and c.supprime_le is null
         where e.id = $1 and e.supprime_le is null
         for update of e`,
        [req.params.id]
      );
      if (echeance.rowCount === 0) return null;

      const ligne = echeance.rows[0];
      const dateCourante = await client.query('select current_date::text as date');
      if (datePaiement && datePaiement > dateCourante.rows[0].date) {
        const erreur = new Error('La date du paiement ne peut pas être dans le futur.');
        erreur.status = 400;
        throw erreur;
      }
      const paiementsExistants = await client.query(
        `select coalesce(sum(montant), 0) as total
         from paiements where echeance_id = $1 and supprime_le is null`,
        [req.params.id]
      );
      const restantMilliemes = Math.round(
        (Number(ligne.montant_prime) - Number(paiementsExistants.rows[0].total)) * 1000
      );
      const montantMilliemes = Math.round(Number(montant) * 1000);
      if (restantMilliemes <= 0) {
        const erreur = new Error('Cette échéance est déjà entièrement encaissée.');
        erreur.status = 409;
        throw erreur;
      }
      if (montantMilliemes > restantMilliemes) {
        const erreur = new Error(`Le montant dépasse le solde restant de ${(restantMilliemes / 1000).toFixed(3)} DT.`);
        erreur.status = 400;
        throw erreur;
      }

      const paiement = await client.query(
        `insert into paiements (
           echeance_id, montant, mode_paiement, reference, remarque, date_paiement,
           feuille_caisse, com_nette, com_nette_saisie, date_feuille_caisse, saisi_par
         ) values (
           $1, $2, $3, $4, $5, coalesce($6, current_date),
           $7, $8, $9, case when $7 then coalesce($10, $6, current_date) else null end, $11
         )
         returning *`,
        [
          req.params.id, montant, modePaiement, reference || null, remarqueNormalisee || null,
          datePaiement || null,
          caisse.feuilleCaisse, caisse.commissionNette, caisse.commissionNetteSaisie,
          dateFeuilleCaisse || null, req.utilisateur.id,
        ]
      );
      await synchroniserResumePaiementsContrat(client, ligne.contrat_id, req.utilisateur.id);

      const statut = await client.query('select statut from echeances where id = $1', [req.params.id]);
      let prochaineEcheance = null;
      if (statut.rows[0]?.statut === 'payee' && ligne.type_echeance === 'terme'
          && ligne.contrat_statut === 'en_cours') {
        prochaineEcheance = await synchroniserProchaineEcheance(client, {
          id: ligne.contrat_id,
          date_effet: ligne.date_effet,
          fractionnement: ligne.fractionnement,
          prime_totale: ligne.prime_totale,
          com_brute: ligne.com_brute,
          echeancier_personnalise: ligne.echeancier_personnalise,
        });
      }
      return {
        paiement: paiement.rows[0],
        statutEcheance: statut.rows[0]?.statut,
        prochaineEcheance,
      };
    });

    if (!resultat) return res.status(404).json({ erreur: 'Échéance introuvable.' });

    res.status(201).json(resultat);
  } catch (erreur) {
    gererErreur(res, erreur, 'echeances.encaissement');
  }
});

// Modification complète d'un paiement existant depuis la fiche contrat.
routeur.put('/:id/paiements/:paiementId', exigerRole('admin', 'agent'), async (req, res) => {
  try {
    const {
      montant, modePaiement, reference, remarquePaiement, remarqueContrat, remarque, datePaiement,
      feuilleCaisse, commissionNette, dateFeuilleCaisse,
    } = req.body || {};
    if (!Number.isFinite(Number(montant)) || Number(montant) <= 0) {
      return res.status(400).json({ erreur: 'Le montant encaissé doit être supérieur à zéro.' });
    }
    if (!MODES_PAIEMENT.includes(modePaiement)) {
      return res.status(400).json({ erreur: 'Mode de paiement invalide.' });
    }
    const remarqueNormalisee = String(remarquePaiement ?? remarqueContrat ?? remarque ?? '').trim();
    if (remarqueNormalisee.length > 2000) {
      return res.status(400).json({ erreur: 'La remarque ne peut pas dépasser 2 000 caractères.' });
    }
    const caisse = normaliserFeuilleCaisse(feuilleCaisse, commissionNette, {
      montant, remarque: remarqueNormalisee,
    });

    const resultat = await transactionAvecUtilisateur(req.utilisateur.id, async (client) => {
      const paiementExistant = await client.query(
        `select p.*, e.montant_prime, e.contrat_id
         from paiements p
         join echeances e on e.id = p.echeance_id and e.supprime_le is null
         join contrats c on c.id = e.contrat_id and c.supprime_le is null
         where p.id = $1 and p.echeance_id = $2 and p.supprime_le is null
         for update of p, e`,
        [req.params.paiementId, req.params.id]
      );
      if (paiementExistant.rowCount === 0) return null;

      const ligne = paiementExistant.rows[0];
      const dateCourante = await client.query('select current_date::text as date');
      if (datePaiement && datePaiement > dateCourante.rows[0].date) {
        const erreur = new Error('La date du paiement ne peut pas être dans le futur.');
        erreur.status = 400;
        throw erreur;
      }
      const autresPaiements = await client.query(
        `select coalesce(sum(montant), 0) as total
         from paiements
         where echeance_id = $1 and id <> $2 and supprime_le is null`,
        [req.params.id, req.params.paiementId]
      );
      const disponibleMilliemes = Math.round(
        (Number(ligne.montant_prime) - Number(autresPaiements.rows[0].total)) * 1000
      );
      if (Math.round(Number(montant) * 1000) > disponibleMilliemes) {
        const erreur = new Error(`Le montant dépasse le maximum autorisé de ${(disponibleMilliemes / 1000).toFixed(3)} DT.`);
        erreur.status = 400;
        throw erreur;
      }

      const paiement = await client.query(
        `update paiements set
           montant = $1, mode_paiement = $2, reference = $3, remarque = $4,
           date_paiement = coalesce($5, date_paiement),
           feuille_caisse = $6, com_nette = $7, com_nette_saisie = $8,
           date_feuille_caisse = case when $6 then coalesce($9, $5, date_feuille_caisse, current_date) else null end,
           saisi_par = $10
         where id = $11 and echeance_id = $12 and supprime_le is null
         returning *`,
        [
          montant, modePaiement, reference || null, remarqueNormalisee || null,
          datePaiement || null, caisse.feuilleCaisse, caisse.commissionNette,
          caisse.commissionNetteSaisie, dateFeuilleCaisse || null,
          req.utilisateur.id, req.params.paiementId, req.params.id,
        ]
      );
      await synchroniserResumePaiementsContrat(client, ligne.contrat_id, req.utilisateur.id);
      const statut = await client.query('select statut from echeances where id = $1', [req.params.id]);
      return { paiement: paiement.rows[0], statutEcheance: statut.rows[0]?.statut };
    });

    if (!resultat) return res.status(404).json({ erreur: 'Paiement introuvable.' });
    return res.json(resultat);
  } catch (erreur) {
    return gererErreur(res, erreur, 'echeances.modification-paiement');
  }
});

// Suppression logique d'un paiement. Le trigger PostgreSQL recalcule le statut de l'échéance.
routeur.delete('/:id/paiements/:paiementId', exigerRole('admin', 'agent'), async (req, res) => {
  try {
    const resultat = await transactionAvecUtilisateur(req.utilisateur.id, async (client) => {
      const paiement = await client.query(
        `select p.id, p.echeance_id, e.contrat_id
         from paiements p
         join echeances e on e.id = p.echeance_id and e.supprime_le is null
         join contrats c on c.id = e.contrat_id and c.supprime_le is null
         where p.id = $1 and p.echeance_id = $2 and p.supprime_le is null
         for update of p, e`,
        [req.params.paiementId, req.params.id]
      );
      if (paiement.rowCount === 0) return null;

      const ligne = paiement.rows[0];
      await client.query(
        `update paiements set supprime_le = now(), supprime_par = $1
         where id = $2 and supprime_le is null`,
        [req.utilisateur.id, req.params.paiementId]
      );
      await synchroniserResumePaiementsContrat(
        client, ligne.contrat_id, req.utilisateur.id
      );
      const echeance = await client.query(
        'select statut from echeances where id = $1',
        [ligne.echeance_id]
      );
      return { statutEcheance: echeance.rows[0]?.statut };
    });
    if (!resultat) return res.status(404).json({ erreur: 'Paiement introuvable.' });
    return res.json({ ok: true, ...resultat });
  } catch (erreur) {
    return gererErreur(res, erreur, 'echeances.suppression-paiement');
  }
});

// Modification manuelle d'une ligne de l'échéancier depuis la fiche contrat.
routeur.put('/:id', exigerRole('admin', 'agent'), async (req, res) => {
  try {
    const { dateEcheance, montant, statut } = req.body || {};
    const statuts = new Set(['a_venir', 'partielle', 'payee', 'impayee']);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateEcheance || ''))) {
      return res.status(400).json({ erreur: "La date de l'échéance est obligatoire." });
    }
    if (!Number.isFinite(Number(montant)) || Number(montant) <= 0) {
      return res.status(400).json({ erreur: "Le montant de l'échéance doit être supérieur à zéro." });
    }
    if (!statuts.has(statut)) return res.status(400).json({ erreur: "Statut d'échéance invalide." });

    const resultat = await transactionAvecUtilisateur(req.utilisateur.id, async (client) => {
      const existante = await client.query(
        `select e.id, e.contrat_id
         from echeances e
         join contrats c on c.id = e.contrat_id and c.supprime_le is null
         where e.id = $1 and e.supprime_le is null
         for update of e`,
        [req.params.id]
      );
      if (existante.rowCount === 0) return null;

      const paiements = await client.query(
        `select coalesce(sum(montant), 0) as montant_regle, current_date::text as date_courante
         from paiements where echeance_id = $1 and supprime_le is null`,
        [req.params.id]
      );
      const totalRegle = Number(paiements.rows[0].montant_regle);
      const montantEcheance = Number(montant);
      const tolerance = 0.0005;
      const annulerPaiements = statut === 'impayee' && totalRegle > 0;
      if (statut === 'impayee' && dateEcheance >= paiements.rows[0].date_courante) {
        const erreur = new Error("Une échéance future ne peut pas être déclarée impayée.");
        erreur.status = 400;
        throw erreur;
      }
      if (!annulerPaiements && montantEcheance + tolerance < totalRegle) {
        const erreur = new Error(`Le montant ne peut pas être inférieur aux paiements déjà saisis (${totalRegle.toFixed(3)} DT).`);
        erreur.status = 400;
        throw erreur;
      }
      let paiementsAnnules = 0;
      if (annulerPaiements) {
        const annulation = await client.query(
          `update paiements set supprime_le = now(), supprime_par = $1
           where echeance_id = $2 and supprime_le is null
           returning id`,
          [req.utilisateur.id, req.params.id]
        );
        paiementsAnnules = annulation.rowCount;
        await synchroniserResumePaiementsContrat(
          client, existante.rows[0].contrat_id, req.utilisateur.id
        );
      }
      const totalRegleActif = annulerPaiements ? 0 : totalRegle;
      const statutCalcule = totalRegleActif >= montantEcheance - tolerance
        ? 'payee'
        : (totalRegleActif > 0 ? 'partielle'
          : (dateEcheance < paiements.rows[0].date_courante ? 'impayee' : 'a_venir'));
      if (statut !== statutCalcule) {
        const erreur = new Error(
          `Le statut financier est calculé depuis les paiements. Le statut attendu est « ${statutCalcule} ».`
        );
        erreur.status = 400;
        throw erreur;
      }
      const echeance = await client.query(
        `update echeances set date_echeance = $1, montant_prime = $2, statut = $3
         where id = $4 and supprime_le is null returning *`,
        [dateEcheance, montantEcheance, statut, req.params.id]
      );
      await client.query(
        `delete from notifications_sms
         where echeance_id = $1 and statut <> 'envoyee'`,
        [req.params.id]
      );
      await client.query(
        `update contrats set echeancier_personnalise = true, modifie_par = $1, modifie_le = now()
         where id = $2`,
        [req.utilisateur.id, existante.rows[0].contrat_id]
      );
      return { ...echeance.rows[0], paiementsAnnules };
    });
    if (!resultat) return res.status(404).json({ erreur: 'Échéance introuvable.' });
    return res.json(resultat);
  } catch (erreur) {
    return gererErreur(res, erreur, 'echeances.modification');
  }
});

// Suppression logique d'une échéance sans paiement, conservée dans le journal d'audit.
routeur.delete('/:id', exigerRole('admin', 'agent'), async (req, res) => {
  try {
    const resultat = await transactionAvecUtilisateur(req.utilisateur.id, async (client) => {
      const echeance = await client.query(
        `select e.id, e.contrat_id
         from echeances e
         join contrats c on c.id = e.contrat_id and c.supprime_le is null
         where e.id = $1 and e.supprime_le is null
         for update of e`,
        [req.params.id]
      );
      if (echeance.rowCount === 0) return null;

      const paiements = await client.query(
        `select count(*)::int as nombre from paiements
         where echeance_id = $1 and supprime_le is null`,
        [req.params.id]
      );
      if (paiements.rows[0].nombre > 0) {
        const erreur = new Error("Supprimez d'abord les paiements de cette échéance.");
        erreur.status = 409;
        throw erreur;
      }

      await client.query(
        `update echeances set supprime_le = now(), supprime_par = $1
         where id = $2 and supprime_le is null`,
        [req.utilisateur.id, req.params.id]
      );
      await client.query(
        `delete from notifications_sms
         where echeance_id = $1 and statut <> 'envoyee'`,
        [req.params.id]
      );
      await client.query(
        `update contrats set echeancier_personnalise = true,
             modifie_par = $1, modifie_le = now()
         where id = $2 and supprime_le is null`,
        [req.utilisateur.id, echeance.rows[0].contrat_id]
      );
      return true;
    });
    if (!resultat) return res.status(404).json({ erreur: 'Échéance introuvable.' });
    return res.json({ ok: true });
  } catch (erreur) {
    return gererErreur(res, erreur, 'echeances.suppression');
  }
});

// Trace une relance (appel, SMS, WhatsApp, e-mail) sur une échéance.
routeur.post('/:id/relances', exigerRole('admin', 'agent'), async (req, res) => {
  try {
    const { typeRelance, note } = req.body || {};
    if (!TYPES_RELANCE.includes(typeRelance)) {
      return res.status(400).json({ erreur: 'Type de relance invalide.' });
    }

    const relance = await transactionAvecUtilisateur(req.utilisateur.id, (client) =>
      client.query(
        `insert into relances (echeance_id, type_relance, note, effectue_par)
         values ($1, $2, $3, $4) returning *`,
        [req.params.id, typeRelance, note || null, req.utilisateur.id]
      )
    );

    res.status(201).json(relance.rows[0]);
  } catch (erreur) {
    gererErreur(res, erreur, 'echeances.relance');
  }
});

module.exports = routeur;

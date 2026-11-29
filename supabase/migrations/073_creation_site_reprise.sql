-- 073 — Création de site sans échec : reprise d'une création interrompue et idempotence.
--
-- progression_generation_site (migration 071) devient l'état de reprise de chaque création :
--   - statut : en_cours, terminee (resultat = réponse renvoyée au navigateur, relue telle quelle si
--     la même demande revient) ou a_reprendre (création arrêtée avant la fin) ;
--   - html_partiel : page déjà écrite par l'IA, enregistrée au plus toutes les 5 secondes ; une
--     création interrompue (coupure réseau, onglet fermé, fonction arrêtée) reprend à partir de
--     ce texte au lieu de tout recommencer.
-- Écriture par le serveur seulement (service role) ; lecture par le propriétaire (RLS de 071).
-- Les lignes de plus d'un jour sont effacées par la route à chaque nouvelle création du compte.
--
-- sites_generes.cle_creation : identifiant de suivi de la création. Un enregistrement relancé
-- après une coupure renvoie le site déjà enregistré (index unique par compte), sans doublon.
--
-- Sans cette migration, la création fonctionne (tentatives, modèle de secours, site de secours),
-- mais sans reprise d'une page partielle ni protection contre un double enregistrement.
-- Prérequis : migration 071 appliquée.

alter table public.progression_generation_site
  add column if not exists statut text not null default 'en_cours',
  add column if not exists html_partiel text,
  add column if not exists resultat jsonb;

alter table public.progression_generation_site
  drop constraint if exists progression_generation_site_statut_check;
alter table public.progression_generation_site
  add constraint progression_generation_site_statut_check check (statut in ('en_cours', 'terminee', 'a_reprendre'));

alter table public.sites_generes
  add column if not exists cle_creation uuid;

create unique index if not exists sites_generes_user_cle_creation_idx
  on public.sites_generes (user_id, cle_creation)
  where cle_creation is not null;

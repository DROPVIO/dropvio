-- 072 — Catalogue personnel : les produits ajoutés par chaque utilisateur depuis le finder
-- (Produits gagnants, bouton « Ajouter au catalogue »).
--
-- Avant : la page Catalogue (/produits-gagnants/catalogue, GET /api/catalogue) listait toute la
-- vue globale produits_dedup, donc des produits que l'utilisateur n'avait jamais ajoutés.
-- Désormais elle ne liste que les lignes de cette table pour le compte connecté.
--
-- Une ligne = un produit du catalogue global (table produits) ajouté par un utilisateur. La clé
-- primaire (user_id, produit_id) empêche les doublons. Produit supprimé du catalogue global :
-- la ligne part avec lui (même règle que catalogue_photos, migration 053).
--
-- RLS : chaque compte lit, ajoute et retire ses seules lignes. La lecture des produits joints
-- reste soumise à la RLS de produits (comptes abonnés, migrations 057/058).
-- Sans cette migration, la page Catalogue et le bouton « Ajouter au catalogue » répondent par un
-- message « fonction pas encore disponible » (code catalogue_migration_requise).

create table if not exists public.catalogue_utilisateur (
  user_id     uuid not null references auth.users (id) on delete cascade,
  produit_id  text not null references public.produits (id) on delete cascade,
  ajoute_le   timestamptz not null default now(),
  primary key (user_id, produit_id)
);

create index if not exists catalogue_utilisateur_user_ajoute_idx
  on public.catalogue_utilisateur (user_id, ajoute_le desc);

alter table public.catalogue_utilisateur enable row level security;

drop policy if exists catalogue_utilisateur_select_own on public.catalogue_utilisateur;
drop policy if exists catalogue_utilisateur_insert_own on public.catalogue_utilisateur;
drop policy if exists catalogue_utilisateur_delete_own on public.catalogue_utilisateur;

create policy catalogue_utilisateur_select_own on public.catalogue_utilisateur
  for select to authenticated using ((select auth.uid()) = user_id);
create policy catalogue_utilisateur_insert_own on public.catalogue_utilisateur
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy catalogue_utilisateur_delete_own on public.catalogue_utilisateur
  for delete to authenticated using ((select auth.uid()) = user_id);

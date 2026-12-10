BEGIN;

-- Mark the original generation. Its existing membership FK and successor chain
-- identify the recipient and later resends even when other masterkeys join.
ALTER TABLE public.invitation_issuances
  ADD COLUMN is_bootstrap boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT invitation_issuances_bootstrap_origin_check CHECK (
    NOT is_bootstrap OR (origin = 'invitation' AND issued_by IS NOT NULL AND supersedes_id IS NULL)
  );

CREATE UNIQUE INDEX invitation_issuances_one_bootstrap_per_organisation
  ON public.invitation_issuances (organisation_id) WHERE is_bootstrap;

GRANT INSERT (is_bootstrap) ON public.invitation_issuances TO tonyai_runtime;

COMMIT;

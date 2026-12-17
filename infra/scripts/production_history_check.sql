-- One separately approved read in QA. Return only booleans.
SELECT (EXISTS (SELECT FROM public.factor_releases)
        OR EXISTS (SELECT FROM public.emission_factors)
        OR EXISTS (SELECT FROM public.factor_parameters)
        OR EXISTS (SELECT FROM public.unit_conversions)
        OR EXISTS (SELECT FROM public.factor_release_events)) AS factor_library_history,
       EXISTS (SELECT FROM public.reviewed_notices) AS reviewed_notices_present,
       EXISTS (SELECT FROM public.invitations) AS retired_invitation_history,
       EXISTS (SELECT FROM public.subsidiaries c JOIN public.subsidiaries p ON c.parent_id=p.id
               WHERE p.retired_at IS NOT NULL) AS retired_parent,
       EXISTS (SELECT FROM public.locations l JOIN public.subsidiaries s ON s.id=l.subsidiary_id
               WHERE s.retired_at IS NOT NULL OR s.node_type='sector_group') AS invalid_location_company,
       EXISTS (SELECT FROM public.activity_records a JOIN public.subsidiaries s ON s.id=a.subsidiary_id
               LEFT JOIN public.locations l ON l.id=a.location_id
               WHERE s.retired_at IS NOT NULL OR s.node_type='sector_group' OR s.control='associate'
               OR l.retired_at IS NOT NULL) AS closed_activity_entity,
       EXISTS (SELECT FROM public.inventory_boundary_subsidiaries b
               JOIN public.subsidiaries s ON s.id=b.subsidiary_id
               WHERE s.node_type='sector_group' OR s.control='associate') AS unreportable_boundary_company,
       EXISTS (SELECT FROM public.reporting_year_closure_exclusions x
               LEFT JOIN public.reporting_year_closures c ON c.id=x.closure_id AND c.organisation_id=x.organisation_id
               WHERE c.scope IS DISTINCT FROM 'organisation' OR c.reopened_at IS NOT NULL) AS invalid_exclusion_history,
       EXISTS (SELECT FROM public.report_issuances) AS historical_report_guard,
       EXISTS (SELECT FROM public.inventory_boundaries WHERE frozen_at IS NOT NULL)
         AS frozen_boundary_guard,
       EXISTS (SELECT FROM public.invitation_issuances WHERE open_key IS NOT NULL
               OR (used_at IS NULL AND superseded_at IS NULL AND cancelled_at IS NULL))
         AS outstanding_invitation,
       EXISTS (SELECT FROM public.storage_intents) AS unsettled_storage,
       EXISTS (SELECT FROM pg_constraint WHERE contype='f' AND NOT convalidated
               AND connamespace IN ('public'::regnamespace, 'auth'::regnamespace)) AS unvalidated_foreign_keys,
       -- The trigger skips NULL organisation IDs. Transfer also refuses unscoped review history.
       EXISTS (SELECT FROM public.audit_log a
               WHERE NOT EXISTS (SELECT FROM public.organisations o WHERE o.id=a.organisation_id)
                 AND (
                   (a.entity IN ('activity_record','fuel_batch') AND a.action IN ('approve','self_approve','reject'))
                   OR (a.entity='activity_record' AND a.action='update'
                       AND a.diff #>> '{transition,to}' IN ('approved','rejected'))
                   OR (a.entity='activity_record' AND EXISTS (
                       SELECT FROM (VALUES (a.diff->'before'), (a.diff->'after')) AS snapshots(image)
                       WHERE (jsonb_typeof(image #> '{calculation,factorId}')='string'
                              AND image #>> '{calculation,factorId}' <> ''
                              AND jsonb_typeof(image #> '{calculation,tCo2e}')='number')
                          OR (a.action='reprice' AND jsonb_typeof(image->'tCo2e')='number')
                   ))
                 )) AS orphan_review_audit,
       EXISTS (SELECT FROM public.activity_records WHERE fuel_batch_id IS NOT NULL) AS fuel_batch_activity,
       EXISTS (SELECT FROM public.activity_records r
               LEFT JOIN public.user_subsidiary_access a
                 ON a.user_id=r.created_by AND a.subsidiary_id=r.subsidiary_id AND a.kind='assigned'
               LEFT JOIN public.user_subsidiary_access c
                 ON c.user_id=r.created_by AND c.subsidiary_id=r.subsidiary_id AND c.kind='central_reporter'
               WHERE r.reported_by_subsidiary_id IS NOT NULL OR r.entry_party IS DISTINCT FROM
                 CASE WHEN c.user_id IS NOT NULL AND (a.role IS NULL OR r.entry_party='central_reporter')
                        THEN 'central_reporter'
                      WHEN a.role='standard_user' THEN 'company_user'
                 END) AS reporting_entity_drift,
       EXISTS (SELECT FROM public.user_subsidiary_access a JOIN public.subsidiaries s ON s.id=a.subsidiary_id
               WHERE s.node_type='sector_group' OR s.control='associate') AS unassignable_company_grant,
       EXISTS (SELECT FROM public.activity_records WHERE status <> 'voided'
               GROUP BY subsidiary_id, category, reporting_year, reporting_period, period_value, location_id
               HAVING bool_or(activity_type IS NULL) AND bool_or(activity_type IS NOT NULL)) AS activity_records_slot_kind,
       EXISTS (SELECT FROM public.activity_records a
               CROSS JOIN LATERAL unnest(ARRAY['January','February','March','April','May','June',
                 'July','August','September','October','November','December']) WITH ORDINALITY m(month_name,n)
               WHERE status <> 'voided' AND entry_party IS NOT NULL AND
                 CASE reporting_period WHEN 'annual' THEN true
                   WHEN 'quarterly' THEN period_value = 'Q' || ((m.n-1)/3+1)::text
                   ELSE period_value=m.month_name END
               GROUP BY subsidiary_id, category, reporting_year, m.n
               HAVING count(DISTINCT entry_party)>1) AS activity_records_single_entry,
       EXISTS (SELECT FROM public.report_datasets) AS report_datasets_guard,
       EXISTS (SELECT FROM public.import_batches b
               WHERE (b.storage_path IS NOT NULL AND b.storage_path NOT IN
                 (SELECT b.organisation_id::text || '/' || b.id::text || '/source.' || e
                  FROM unnest(ARRAY['csv','xls','xlsx']) AS e))
               OR (b.status='processing' AND (b.source='bulk' AND b.state IN ('draft','discarded','sent')) IS NOT TRUE))
               AS invalid_import_batch,
       EXISTS (SELECT FROM (
                   SELECT subsidiary_id,organisation_id FROM public.boundary_declaration_entities UNION ALL
                   SELECT subsidiary_id,organisation_id FROM public.boundary_declaration_cells UNION ALL
                   SELECT subsidiary_id,organisation_id FROM public.boundary_declaration_policies UNION ALL
                   SELECT subsidiary_id,organisation_id FROM public.boundary_declaration_sources
               ) d LEFT JOIN public.subsidiaries s ON s.id=d.subsidiary_id AND s.organisation_id=d.organisation_id
               WHERE s.id IS NULL OR s.node_type='sector_group' OR s.control='associate') AS guard_declaration_year,
       (EXISTS (SELECT FROM public.inventory_boundary_subsidiaries b WHERE NOT EXISTS
                 (SELECT FROM public.subsidiaries s WHERE s.id=b.subsidiary_id AND s.organisation_id=b.organisation_id))
        OR EXISTS (SELECT FROM public.inventory_boundary_sites b WHERE NOT EXISTS
                 (SELECT FROM public.locations l WHERE l.id=b.location_id AND l.subsidiary_id=b.subsidiary_id)))
                 AS boundary_require_live_node,
       EXISTS (SELECT FROM public.inventory_boundary_sites b WHERE NOT EXISTS
               (SELECT FROM public.inventory_boundary_subsidiaries s WHERE s.boundary_id=b.boundary_id
                AND s.subsidiary_id=b.subsidiary_id AND b.first_month>=s.first_month AND b.last_month<=s.last_month))
                AS inventory_boundary_sites_frozen,
       EXISTS (SELECT FROM public.user_subsidiary_access a
               WHERE EXISTS (SELECT FROM public.organisation_memberships m WHERE m.profile_id=a.user_id
                    AND m.organisation_id=a.organisation_id AND m.role IN ('masterkey','auditor'))
               OR (a.role='super_admin' AND NOT EXISTS (SELECT FROM public.organisation_memberships m
                    WHERE m.organisation_id=a.organisation_id AND m.role='masterkey'))) AS user_subsidiary_access_role_holder;

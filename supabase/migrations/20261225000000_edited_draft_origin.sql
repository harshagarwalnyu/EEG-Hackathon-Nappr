-- 'fixture' now means unedited fixture text, the only draft text guests may read.
update outreach_drafts d set generated_by = 'llm'
where d.generated_by = 'fixture'
  and exists (select 1 from audit_events a where a.workspace_id = d.workspace_id and a.target_id = d.id::text and a.action = 'outreach.edit');

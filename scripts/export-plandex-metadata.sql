\set ON_ERROR_STOP on

-- Run against a local, consistent backup of the Plandex PostgreSQL database.
-- Required psql variable: org_id (a single authorized organization's UUID).
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH scoped_projects AS (
  SELECT id, name FROM projects WHERE org_id = :'org_id'::uuid
), scoped_plans AS (
  SELECT p.id, p.name, p.project_id, p.archived_at
  FROM plans p JOIN scoped_projects j ON j.id = p.project_id
  WHERE p.org_id = :'org_id'::uuid
), scoped_branches AS (
  SELECT b.id, b.name, b.plan_id, b.parent_branch_id, b.created_at, b.updated_at, b.archived_at
  FROM branches b JOIN scoped_plans p ON p.id = b.plan_id
  WHERE b.org_id = :'org_id'::uuid AND b.deleted_at IS NULL
)
SELECT jsonb_build_object(
  'version', 1, 'organizationId', :'org_id'::uuid,
  'projects', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name) ORDER BY id), '[]'::jsonb) FROM scoped_projects),
  'plans', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'projectId', project_id,
    'archived', archived_at IS NOT NULL) ORDER BY id), '[]'::jsonb) FROM scoped_plans),
  'branches', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'planId', plan_id,
    'parentId', parent_branch_id, 'archived', archived_at IS NOT NULL,
    'createdAt', to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'updatedAt', to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ORDER BY id), '[]'::jsonb) FROM scoped_branches)
);
COMMIT;

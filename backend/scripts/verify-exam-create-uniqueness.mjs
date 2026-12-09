// Disposable PostgreSQL only; never connects to the application database.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { PGlite } = await import(process.env.PGLITE_MODULE_PATH
  ? pathToFileURL(process.env.PGLITE_MODULE_PATH).href : '@electric-sql/pglite');

const trialMigration = await readFile(new URL('../migrations/018_share_free_trials_by_institution.sql', import.meta.url), 'utf8');
const trialTrigger = trialMigration.slice(trialMigration.indexOf('CREATE OR REPLACE FUNCTION enforce_free_assessment_trial_limit()'));
const removeTrialMigration = await readFile(new URL('../migrations/037_remove_free_quiz_trial_limit.sql', import.meta.url), 'utf8');

const teacher = '00000000-0000-4000-8000-000000000001';
const institution = '00000000-0000-4000-8000-000000000002';

async function fixture(member) {
  const db = await PGlite.create();
  await db.exec(`
    CREATE TABLE users (
      id uuid PRIMARY KEY,
      subscription_status text,
      free_assessment_trials_used integer NOT NULL DEFAULT 0,
      CONSTRAINT users_free_assessment_trials_used_check CHECK (free_assessment_trials_used BETWEEN 0 AND 5)
    );
    CREATE TABLE organizations (
      id uuid PRIMARY KEY,
      subscription_status text,
      free_assessment_trials_used integer NOT NULL DEFAULT 0,
      CONSTRAINT organizations_free_assessment_trials_used_check CHECK (free_assessment_trials_used BETWEEN 0 AND 5)
    );
    CREATE TABLE organization_members (user_id uuid, organization_id uuid, created_at timestamptz DEFAULT now());
    CREATE TABLE teacher_quizzes (id uuid PRIMARY KEY, teacher_id text NOT NULL, title text);
    INSERT INTO users (id, subscription_status, free_assessment_trials_used) VALUES ('${teacher}','free', 5);
    INSERT INTO organizations (id, subscription_status, free_assessment_trials_used) VALUES ('${institution}','free', 5);
    ${member ? `INSERT INTO organization_members (user_id, organization_id) VALUES ('${teacher}', '${institution}');` : ''}
  `);
  await db.exec(trialTrigger);
  await db.exec(removeTrialMigration);
  return db;
}

for (const member of [false, true]) {
  test(`migration 037 allows unlimited quizzes for ${member ? 'institution' : 'independent'} teachers and resets obsolete counters`, async () => {
    const db = await fixture(member);
    try {
      const owner = member ? 'organizations' : 'users';
      assert.equal((await db.query(`SELECT free_assessment_trials_used AS used FROM ${owner}`)).rows[0].used, 0);
      for (let i = 1; i <= 8; i += 1) {
        const id = `00000000-0000-4000-8000-00000000001${i}`;
        await db.exec(`INSERT INTO teacher_quizzes VALUES ('${id}','${teacher}','Exam ${i}')`);
      }
      assert.equal((await db.query('SELECT count(*)::int AS n FROM teacher_quizzes')).rows[0].n, 8);
      // Duplicate primary key must still be rejected for idempotent creates.
      await assert.rejects(
        db.exec(`INSERT INTO teacher_quizzes VALUES ('00000000-0000-4000-8000-000000000011','${teacher}','Exam 1')`),
        /duplicate key/,
      );
      assert.equal((await db.query('SELECT count(*)::int AS n FROM teacher_quizzes')).rows[0].n, 8);
    } finally {
      await db.close();
    }
  });
}

-- Expert lessons apply as soon as the expert gives them (2026-10-31): the expert accountant is the platform's own
-- trainer, so there is no review step. A lesson is the expert's instruction in their own words, numbered steps
-- included, so it can be long. The platform admin can still edit a lesson or switch it off.
alter table ai_lessons drop constraint ai_lessons_text_check;
alter table ai_lessons add constraint ai_lessons_text_check check (length(text) <= 4000);
alter table ai_lessons alter column active set default true;
-- what the user says or does that this lesson is for ("عندما يقول المستخدم: عندي موديل جديد…")
alter table ai_lessons add column trigger text check (length(trigger) <= 400);

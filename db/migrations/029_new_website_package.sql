-- LINKARO: migracja 029. vornvex bez strony dostaje pakiet 'website' (publiczna cena od £550). Historyczne wiersze bez zmian.
ALTER TABLE lead_assessments DROP CONSTRAINT lead_assessments_recommended_package_check;
ALTER TABLE lead_assessments ADD CONSTRAINT lead_assessments_recommended_package_check
    CHECK (recommended_package IN ('protect', 'optimise', 'growth', 'rebuild', 'rescue', 'website'));
ALTER TABLE lead_assessment_history DROP CONSTRAINT lead_assessment_history_recommended_package_check;
ALTER TABLE lead_assessment_history ADD CONSTRAINT lead_assessment_history_recommended_package_check
    CHECK (recommended_package IN ('protect', 'optimise', 'growth', 'rebuild', 'rescue', 'website'));

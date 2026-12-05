-- Holdfast B4.2: Snowflake objects for the data agent's managed MCP server.
-- Run as HOLDFAST_ROLE, which owns HOLDFAST_B42 and its PUBLIC schema, with the X-Small warehouse HOLDFAST_WH
-- (auto-suspend 60 s; suspend it explicitly after each run). load.py fills the tables from Parquet files of the
-- public SponsorAtlas marts (rebuilt locally with dbt-duckdb, see README.md).
-- The MCP server exposes exactly one tool, the Cortex Agent. It never exposes SQL execution: a caller that could run
-- SQL would bypass the agent's semantic view and instructions.

USE ROLE HOLDFAST_ROLE;
USE WAREHOUSE HOLDFAST_WH;
USE SCHEMA HOLDFAST_B42.PUBLIC;

-- 1. Tables: a column subset of the public marts (labor condition applications, employers, occupations,
--    geography, wage benchmarks). Applicant-side and private models are not loaded.
CREATE TABLE IF NOT EXISTS LCA_CASE (
  CASE_NUMBER VARCHAR NOT NULL PRIMARY KEY,
  CASE_STATUS VARCHAR,
  IS_CERTIFIED BOOLEAN,
  VISA_CLASS VARCHAR,
  JOB_TITLE VARCHAR,
  EMPLOYER_ID VARCHAR,
  SOURCE_EMPLOYER_NAME VARCHAR,
  OCCUPATION_KEY VARCHAR,
  SOC_CODE VARCHAR,
  GEOGRAPHY_KEY VARCHAR,
  WORKSITE_STATE VARCHAR,
  FISCAL_YEAR NUMBER(4,0),
  DECISION_DATE DATE,
  WAGE_UNIT VARCHAR,
  ANNUAL_WAGE NUMBER(24,2),
  WORKER_POSITIONS NUMBER(10,0)
);

CREATE TABLE IF NOT EXISTS EMPLOYER (
  EMPLOYER_ID VARCHAR NOT NULL PRIMARY KEY,
  EMPLOYER_NAME VARCHAR,
  CITY VARCHAR,
  STATE VARCHAR
);

CREATE TABLE IF NOT EXISTS OCCUPATION (
  OCCUPATION_KEY VARCHAR NOT NULL PRIMARY KEY,
  SOC_CODE VARCHAR,
  SOC_TITLE VARCHAR,
  MAJOR_TITLE VARCHAR,
  SOC_VINTAGE VARCHAR
);

CREATE TABLE IF NOT EXISTS GEOGRAPHY (
  GEOGRAPHY_KEY VARCHAR NOT NULL PRIMARY KEY,
  STATE_CODE VARCHAR,
  GEOGRAPHY_TITLE VARCHAR,
  GEOGRAPHY_LEVEL VARCHAR,
  CBSA_TITLE VARCHAR
);

CREATE TABLE IF NOT EXISTS WAGE_BENCHMARK (
  OCCUPATION_KEY VARCHAR NOT NULL,
  GEOGRAPHY_KEY VARCHAR NOT NULL,
  SOC_CODE VARCHAR,
  AREA_TITLE VARCHAR,
  SURVEY_YEAR NUMBER(4,0),
  ANNUAL_MEDIAN_WAGE NUMBER(24,2),
  ANNUAL_P25_WAGE NUMBER(24,2),
  ANNUAL_P75_WAGE NUMBER(24,2),
  TOTAL_EMPLOYMENT NUMBER(12,0),
  PRIMARY KEY (OCCUPATION_KEY, GEOGRAPHY_KEY, SURVEY_YEAR)
);

-- 2. Semantic view over the tables (the agent's only data source).
CREATE OR REPLACE SEMANTIC VIEW LCA_WAGES
  TABLES (
    cases AS HOLDFAST_B42.PUBLIC.LCA_CASE PRIMARY KEY (case_number)
      COMMENT = 'One labor condition application (LCA) case, latest disclosed version',
    employers AS HOLDFAST_B42.PUBLIC.EMPLOYER PRIMARY KEY (employer_id)
      COMMENT = 'Resolved employer identity, current attributes',
    occupations AS HOLDFAST_B42.PUBLIC.OCCUPATION PRIMARY KEY (occupation_key)
      COMMENT = 'SOC occupation',
    places AS HOLDFAST_B42.PUBLIC.GEOGRAPHY PRIMARY KEY (geography_key)
      COMMENT = 'Worksite county or BLS area',
    benchmarks AS HOLDFAST_B42.PUBLIC.WAGE_BENCHMARK PRIMARY KEY (occupation_key, geography_key, survey_year)
      COMMENT = 'BLS OEWS wage percentiles by occupation and area'
  )
  RELATIONSHIPS (
    case_employer AS cases (employer_id) REFERENCES employers,
    case_occupation AS cases (occupation_key) REFERENCES occupations,
    case_place AS cases (geography_key) REFERENCES places,
    benchmark_occupation AS benchmarks (occupation_key) REFERENCES occupations,
    benchmark_place AS benchmarks (geography_key) REFERENCES places
  )
  FACTS (
    cases.annual_wage AS cases.annual_wage COMMENT = 'Offered wage annualized from its unit, USD',
    cases.worker_positions AS cases.worker_positions,
    benchmarks.annual_median_wage AS benchmarks.annual_median_wage COMMENT = 'BLS annual median wage, USD',
    benchmarks.total_employment AS benchmarks.total_employment
  )
  DIMENSIONS (
    cases.case_status AS cases.case_status,
    cases.visa_class AS cases.visa_class,
    cases.job_title AS cases.job_title,
    cases.fiscal_year AS cases.fiscal_year WITH SYNONYMS = ('FY', 'federal fiscal year') COMMENT = 'Federal fiscal year of the decision',
    cases.worksite_state AS cases.worksite_state WITH SYNONYMS = ('state') COMMENT = 'Two-letter worksite state code',
    cases.decision_date AS cases.decision_date,
    employers.employer_name AS employers.employer_name WITH SYNONYMS = ('company', 'sponsor'),
    employers.employer_state AS employers.state,
    occupations.soc_code AS occupations.soc_code,
    occupations.soc_title AS occupations.soc_title WITH SYNONYMS = ('occupation'),
    occupations.major_group AS occupations.major_title,
    places.geography_title AS places.geography_title,
    places.cbsa_title AS places.cbsa_title WITH SYNONYMS = ('metro area'),
    benchmarks.survey_year AS benchmarks.survey_year,
    benchmarks.area_title AS benchmarks.area_title
  )
  METRICS (
    cases.case_count AS COUNT(cases.case_number) COMMENT = 'Number of LCA cases',
    cases.certified_case_count AS COUNT_IF(cases.is_certified) COMMENT = 'Cases with a certified status',
    cases.certification_rate AS DIV0(COUNT_IF(cases.is_certified), COUNT(cases.case_number)) COMMENT = 'Certified cases / all cases',
    cases.positions AS SUM(cases.worker_positions) COMMENT = 'Worker positions requested',
    cases.median_offered_wage AS MEDIAN(cases.annual_wage) COMMENT = 'Median annualized offered wage, USD',
    benchmarks.median_benchmark_wage AS MEDIAN(benchmarks.annual_median_wage) COMMENT = 'Median of BLS area medians, USD'
  )
  COMMENT = 'Labor condition applications with employer, occupation, worksite and BLS wage benchmarks (public data)';

-- 3. Cortex Agent: one Cortex Analyst tool over the semantic view; it reads, never writes.
CREATE OR REPLACE AGENT LCA_AGENT
  COMMENT = 'Holdfast B4.2 data agent over LCA_WAGES'
  FROM SPECIFICATION $$
models:
  orchestration: auto
orchestration:
  budget:
    seconds: 60
    tokens: 16000
instructions:
  response: "Answer in one or two sentences and state the numbers you used. Say when the data cannot answer the question."
  orchestration: "Use the LCA analyst tool for every question about cases, employers, occupations, worksites or wages."
tools:
  - tool_spec:
      type: cortex_analyst_text_to_sql
      name: lca_analyst
      description: "Counts, rates and wages from labor condition applications and BLS wage benchmarks."
tool_resources:
  lca_analyst:
    semantic_view: HOLDFAST_B42.PUBLIC.LCA_WAGES
    execution_environment:
      type: warehouse
      warehouse: HOLDFAST_WH
      query_timeout: 60
$$;

-- 4. Managed MCP server with the agent as its only tool (no SYSTEM_EXECUTE_SQL, no GENERIC tools).
CREATE OR REPLACE MCP SERVER HOLDFAST_LCA_MCP
  FROM SPECIFICATION $$
tools:
  - title: "LCA wage agent"
    name: "lca_agent"
    type: "CORTEX_AGENT_RUN"
    identifier: "HOLDFAST_B42.PUBLIC.LCA_AGENT"
    description: "Answers questions about labor condition applications, employers, occupations and BLS wage benchmarks."
    annotations:
      readOnlyHint: true
      openWorldHint: false
$$;

-- Suspend the warehouse when done. `load.py setup` does it in its finally block; in a worksheet run
-- ALTER WAREHOUSE HOLDFAST_WH SUSPEND (it fails harmlessly when the warehouse is already suspended).

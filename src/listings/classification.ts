import { pool } from '../db.js';
import type { AtsProvider, NormalizedJobListing } from '../types.js';

export const LISTING_CLASSIFICATION_VERSION = 4;

export const jobCategoryLabels: Record<string, string> = {
  software_engineering: 'Software engineering',
  it_infrastructure: 'IT / infrastructure',
  data_analytics: 'Data / analytics',
  healthcare: 'Healthcare',
  ai_safety: 'AI safety / evaluation',
  data_annotation: 'Data annotation',
  field_operations: 'Field operations',
  trades_maintenance: 'Trades / maintenance',
  gaming_entertainment: 'Gaming / entertainment',
  transportation_logistics: 'Transportation / logistics',
  travel_hospitality: 'Travel / hospitality',
  facilities: 'Facilities',
  retail: 'Retail',
  fitness_recreation: 'Fitness / recreation',
  product: 'Product',
  design: 'Design',
  sales: 'Sales',
  marketing: 'Marketing',
  operations: 'Operations',
  finance: 'Finance',
  customer_support: 'Customer support',
  other: 'Other',
  unknown: 'Unknown'
};

export const engineeringSpecialtyLabels: Record<string, string> = {
  backend_api: 'Backend / API',
  frontend: 'Frontend',
  full_stack: 'Full-stack',
  infrastructure_devops: 'DevOps / SRE',
  platform_infrastructure: 'Platform / infrastructure',
  data_engineering: 'Data engineering',
  machine_learning_ai: 'Machine learning / AI',
  mobile: 'Mobile',
  security: 'Security',
  qa_testing: 'QA / testing',
  embedded_systems: 'Embedded / systems',
  other_software: 'Other software engineering'
};

type ListingText = Pick<NormalizedJobListing, 'title' | 'description' | 'department' | 'team'>;

const specialtyPatterns: Array<[string, RegExp]> = [
  ['backend_api', /\b(back[ -]?end|api|server[ -]?side|node\.?js|golang|go engineer|java engineer|ruby|django|rails)\b/i],
  ['frontend', /\b(front[ -]?end|ui engineer|react|vue|angular|svelte|css)\b/i],
  ['full_stack', /\b(full[ -]?stack)\b/i],
  ['infrastructure_devops', /\b(devops|sre|site reliability|infrastructure engineer|kubernetes|terraform|cloud engineer)\b/i],
  ['platform_infrastructure', /\b(platform engineer|platform infrastructure|systems platform|developer platform)\b/i],
  ['data_engineering', /\b(data engineer|analytics engineer|etl|data platform)\b/i],
  ['machine_learning_ai', /\b(machine learning|ml engineer|artificial intelligence|ai engineer|large language model|llm|generative ai)\b/i],
  ['mobile', /\b(mobile engineer|ios|android|swift|kotlin)\b/i],
  ['security', /\b(security engineer|application security|appsec|cybersecurity|cloud security)\b/i],
  ['qa_testing', /\b(qa engineer|quality assurance|test automation|software tester|sdet|test engineer)\b/i],
  ['embedded_systems', /\b(embedded|firmware|systems engineer|real[- ]time systems)\b/i],
  ['other_software', /\b(software engineer|software developer|engineering manager|engineering lead|developer)\b/i]
];

let technologyTaxonomy: Array<{ label: string; aliases: string[] }> = [
  { label: 'typescript', aliases: ['typescript', 'type script'] },
  { label: 'javascript', aliases: ['javascript', 'ecmascript'] },
  { label: 'python', aliases: ['python'] },
  { label: 'node.js', aliases: ['node.js', 'nodejs', 'node js'] },
  { label: 'react', aliases: ['react', 'react.js', 'reactjs'] },
  { label: 'vue', aliases: ['vue', 'vue.js', 'vuejs'] },
  { label: 'angular', aliases: ['angular'] },
  { label: 'java', aliases: ['java'] },
  { label: 'c#', aliases: ['c#', 'c-sharp'] },
  { label: 'go', aliases: ['golang'] },
  { label: 'rust', aliases: ['rust'] },
  { label: 'ruby', aliases: ['ruby'] },
  { label: 'postgresql', aliases: ['postgresql', 'postgres'] },
  { label: 'sql', aliases: ['sql'] },
  { label: 'aws', aliases: ['aws', 'amazon web services'] },
  { label: 'gcp', aliases: ['gcp', 'google cloud'] },
  { label: 'azure', aliases: ['azure', 'microsoft azure'] },
  { label: 'kubernetes', aliases: ['kubernetes', 'k8s'] },
  { label: 'terraform', aliases: ['terraform'] },
  { label: 'docker', aliases: ['docker'] },
  { label: 'graphql', aliases: ['graphql'] },
  { label: 'llm', aliases: ['llm', 'large language model'] },
  { label: 'pytorch', aliases: ['pytorch'] },
  { label: 'tensorflow', aliases: ['tensorflow'] }
];
let compiledTechnologyTaxonomy: Array<{ label: string; patterns: RegExp[] }>;

export async function loadTechnologyTaxonomy() {
  const result = await pool.query<{ canonical: string; alias: string }>('SELECT canonical, alias FROM listing_technology_aliases WHERE enabled=true ORDER BY canonical, alias');
  if (!result.rows.length) return;
  const grouped = new Map<string, string[]>();
  for (const row of result.rows) grouped.set(row.canonical, [...(grouped.get(row.canonical) ?? []), row.alias]);
  technologyTaxonomy = [...grouped.entries()].map(([label, aliases]) => ({ label, aliases }));
  compiledTechnologyTaxonomy = compileTechnologyTaxonomy(technologyTaxonomy);
}

function body(listing: ListingText): string {
  return [listing.title, listing.description, listing.department, listing.team].filter(Boolean).join(' ');
}

function boundaryPattern(alias: string): RegExp {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
}

function compileTechnologyTaxonomy(taxonomy: Array<{ label: string; aliases: string[] }>) {
  return taxonomy.map(({ label, aliases }) => ({ label, patterns: aliases.map(boundaryPattern) }));
}

compiledTechnologyTaxonomy = compileTechnologyTaxonomy(technologyTaxonomy);

export function classifyEngineeringSpecialties(listing: ListingText): string[] {
  // Engineering skills and technologies often appear in company boilerplate
  // even when the role itself is in sales, operations, or another function.
  // Use the role title and organizational labels to identify specialties;
  // descriptions remain useful for general job category signals below.
  const text = [listing.title, listing.department, listing.team].filter(Boolean).join(' ');
  return specialtyPatterns.filter(([, pattern]) => pattern.test(text)).map(([specialty]) => specialty);
}

export function extractListingTechnologies(listing: ListingText): string[] {
  const text = body(listing);
  return compiledTechnologyTaxonomy.filter(({ patterns }) => patterns.some((pattern) => pattern.test(text))).map(({ label }) => label);
}

export function classifyJobCategory(listing: ListingText, specialties = classifyEngineeringSpecialties(listing)): string {
  const text = body(listing);
  if (specialties.includes('infrastructure_devops') || specialties.includes('platform_infrastructure')) return 'it_infrastructure';
  if (specialties.some((specialty) => ['backend_api', 'frontend', 'full_stack', 'mobile', 'security', 'qa_testing', 'embedded_systems', 'other_software'].includes(specialty))) return 'software_engineering';
  if (specialties.includes('data_engineering') || specialties.includes('machine_learning_ai')) return 'data_analytics';
  const domainPatterns: Array<[string, RegExp]> = [
    ['healthcare', /\b(registered nurse|nurse practitioner|nursing|psychiatric|psychiatrist|mental health|behavior technician|registered behavior technician|\brbt\b|\bbcba\b|behavior analyst|care manager|caregiver|auxiliaire de vie|aide à domicile|physician|clinical|patient care|medical assistant|\bcna\b|physical therapist|occupational therapist|dental hygienist|social worker|lcsw)\b/i],
    ['ai_safety', /\b(ai safety|ai safety practitioner|ai safety specialist|expert evaluator)\b/i],
    ['data_annotation', /\b(data annotation|annotation expert|annotation specialist|transcription and annotation|pdf annotation|document annotation|bengali document specialist)\b/i],
    ['field_operations', /\b(mapping data collection|mobile mapping|field data collection|data collector|surveyor|field projects)\b/i],
    ['trades_maintenance', /\b(heavy equipment (field |shop )?technician|heavy equipment mechanic|mechanical fitter|gmp technician|floor technician|maintenance mechanic)\b/i],
    ['gaming_entertainment', /\b(game presenter|casino dealer|live dealer)\b/i],
    ['transportation_logistics', /\b(cdl|owner operator|truck driver|over the road|\botr\b|traffic management|streetworks|delivery driver|\bdriver\b|fleet|inventory|logistics|transportation)\b/i],
    ['travel_hospitality', /\b(travel specialist|travel assistance|travel assistant|travel consultant|travel advisor|travel agent|tourism|hospitality|servicio al cliente en viajes|representante de servicio al cliente en viajes|kitchen staff|cook|service staff|housekeeper|housekeeping)\b/i],
    ['facilities', /\b(custodian|custodial|janitor|janitorial|cleaner|housekeeping|facilities maintenance)\b/i],
    ['retail', /\b(merchandiser|merchandising|retail associate|retail sales|retail support|store associate|visual merchandising|meatcutter|cashier)\b/i],
    ['fitness_recreation', /\b(fitness instructor|group fitness|personal trainer|personal training manager|recreation instructor|lifeguard|soccer coach|youth soccer coach)\b/i]
  ];
  const domainCategory = domainPatterns.find(([, pattern]) => pattern.test(text))?.[0];
  if (domainCategory) return domainCategory;
  const patterns: Array<[string, RegExp]> = [
    ['product', /\b(product manager|product management|product owner|product designer)\b/i],
    ['design', /\b(ux|ui designer|visual designer|design lead|user researcher)\b/i],
    ['sales', /\b(sales|account executive|business development|sales development)\b/i],
    ['marketing', /\b(marketing|seo|content strategist|growth marketer|brand)\b/i],
    ['operations', /\b(operations|data entry|program manager|project manager|service delivery manager|executive assistant|receptionist|wedding coordinator|managing director|recruiter|people operations|human resources)\b/i],
    ['finance', /\b(finance|accounting|controller|bookkeeper|financial analyst|financial consultant)\b/i],
    ['customer_support', /\b(customer support|customer service|customer success|technical support|help desk|[a-z-]+-speaking agent|conseiller clientèle)\b/i],
    ['data_analytics', /\b(data analyst|data science|data scientist|analytics|business intelligence)\b/i]
  ];
  return patterns.find(([, pattern]) => pattern.test(text))?.[0] ?? (text.trim() ? 'other' : 'unknown');
}

export function classifyListing(listing: ListingText) {
  const engineeringSpecialties = classifyEngineeringSpecialties(listing);
  const technologies = extractListingTechnologies(listing);
  const primarySpecialty = engineeringSpecialties[0] ?? '';
  return {
    jobCategory: classifyJobCategory(listing, engineeringSpecialties),
    primarySpecialty,
    engineeringSpecialties,
    technologies,
    version: LISTING_CLASSIFICATION_VERSION,
    method: 'deterministic-taxonomy'
  };
}

type ClassificationRow = { id: string; title: string; description: string; department: string; team: string };

export async function backfillListingClassification() {
  let processed = 0;
  while (true) {
    const result = await pool.query<ClassificationRow>(`SELECT id, title, description, department, team
      FROM job_listings
      WHERE classification_backfilled_at IS NULL OR classification_version < $1
      ORDER BY id
      LIMIT 500`, [LISTING_CLASSIFICATION_VERSION]);
    if (!result.rows.length) break;
    const updates = result.rows.map((row) => {
      const classification = classifyListing(row);
      return {
        id: row.id,
        job_category: classification.jobCategory,
        primary_specialty: classification.primarySpecialty,
        engineering_specialties: classification.engineeringSpecialties,
        technologies: classification.technologies,
        classification_version: classification.version,
        classification_method: classification.method
      };
    });
    await pool.query(`UPDATE job_listings AS listing
      SET job_category=updates.job_category,
          primary_specialty=updates.primary_specialty,
          engineering_specialties=updates.engineering_specialties,
          technologies=updates.technologies,
          classification_version=updates.classification_version,
          classification_method=updates.classification_method,
          classification_backfilled_at=now(),
          updated_at=now()
      FROM jsonb_to_recordset($1::jsonb) AS updates(
        id uuid,
        job_category text,
        primary_specialty text,
        engineering_specialties jsonb,
        technologies jsonb,
        classification_version integer,
        classification_method text
      )
      WHERE listing.id=updates.id`, [JSON.stringify(updates)]);
    processed += result.rows.length;
    if (processed % 5_000 === 0) console.info(`Listing classification backfill: ${processed} listings processed`);
  }
  console.info(`Listing classification backfill complete: ${processed} listings processed`);
}

type CatalogRow = [id: string, data: Record<string, unknown>];
export function catalogEntries(
  rows: CatalogRow[],
  constraints: { field: string; direction: string }[]
): CatalogRow[];
export const reportCatalogCases: {
  name: string;
  rows: CatalogRow[];
  game: Record<string, string>;
  fields: [key: string, label: string][];
  teamLabel: string;
}[];

import { getAccess } from '@/lib/auth';
import { route } from '@/lib/http';
import { COMPETITOR_CSV_TEMPLATE } from '@/lib/sources/csv-competitor';

export const GET = route(async () => {
  await getAccess();
  return new Response(COMPETITOR_CSV_TEMPLATE, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="competitor-observations-template.csv"' },
  });
});

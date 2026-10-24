const productionSiteUrl = 'https://qlineage.app';

export const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || productionSiteUrl).replace(/\/$/, '');

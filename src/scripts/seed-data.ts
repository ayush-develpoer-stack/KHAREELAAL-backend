/**
 * Initial taxonomy. Editable afterwards from the admin dashboard.
 * No news articles are seeded — all content comes from the newsroom.
 */
export interface SeedCategory {
  name: string;
  slug: string;
  englishName: string;
  navOrder: number;
  showOnHome?: boolean;
  homeOrder?: number;
  homeLayout?: 'grid' | 'list' | 'lead' | 'compact';
  homeTitle?: string;
  description?: string;
  englishDescription?: string;
  seoTitle?: string;
  metaDescription?: string;
  seoTitleEnglish?: string;
  metaDescriptionEnglish?: string;
}

/** SEO + English fields per category slug (bilingual category pages). */
const SEO: Record<string, Pick<SeedCategory, 'englishDescription' | 'seoTitle' | 'metaDescription' | 'seoTitleEnglish' | 'metaDescriptionEnglish'>> = {
  'madhya-pradesh': { englishDescription: 'Latest news from Madhya Pradesh: government, administration and public life.', seoTitle: 'मध्य प्रदेश समाचार – ताज़ा खबरें', metaDescription: 'मध्य प्रदेश की ताज़ा खबरें: सरकार, प्रशासन, शहर, गाँव और जनजीवन से जुड़े समाचार।', seoTitleEnglish: 'Madhya Pradesh News – Latest Updates', metaDescriptionEnglish: 'Latest Madhya Pradesh news on government, administration, cities, villages and public life.' },
  bharat: { englishDescription: 'Top national news from across India.', seoTitle: 'देश की खबरें – राष्ट्रीय समाचार', metaDescription: 'देश भर की प्रमुख राष्ट्रीय खबरें, नीतियाँ और जनहित के समाचार।', seoTitleEnglish: 'National News – India', metaDescriptionEnglish: 'Top national news from across India: policy, public interest and major developments.' },
  rajniti: { englishDescription: 'Politics, elections and policy decisions.', seoTitle: 'राजनीति समाचार – चुनाव और नीतियाँ', metaDescription: 'राजनीति, चुनाव, लोकतंत्र और नीतिगत फ़ैसलों से जुड़ी खबरें।', seoTitleEnglish: 'Politics News – Elections and Policy', metaDescriptionEnglish: 'News on politics, elections, democracy and policy decisions.' },
  arthvyavastha: { englishDescription: 'Markets, business, budget and the economy.', seoTitle: 'व्यापार और अर्थव्यवस्था समाचार', metaDescription: 'बाज़ार, कारोबार, स्टार्टअप, बजट और अर्थव्यवस्था की खबरें।', seoTitleEnglish: 'Business and Economy News', metaDescriptionEnglish: 'News on markets, business, startups, budgets and the economy.' },
  shiksha: { englishDescription: 'Schools, colleges, exams and results.', seoTitle: 'शिक्षा समाचार – स्कूल, कॉलेज, परीक्षा', metaDescription: 'स्कूल, कॉलेज, परीक्षा, परिणाम और करियर से जुड़ी शिक्षा की खबरें।', seoTitleEnglish: 'Education News – Schools, Colleges, Exams', metaDescriptionEnglish: 'Education news on schools, colleges, exams, results and careers.' },
  swasthya: { englishDescription: 'Health, medicine and lifestyle.', seoTitle: 'स्वास्थ्य समाचार', metaDescription: 'स्वास्थ्य, चिकित्सा सुविधाओं, जागरूकता और जीवनशैली से जुड़ी खबरें।', seoTitleEnglish: 'Health News', metaDescriptionEnglish: 'News on health, medical services, awareness and lifestyle.' },
  takneek: { englishDescription: 'Technology, gadgets and the digital world.', seoTitle: 'टेक्नोलॉजी समाचार – गैजेट और डिजिटल', metaDescription: 'टेक्नोलॉजी, गैजेट, इंटरनेट और डिजिटल दुनिया की खबरें।', seoTitleEnglish: 'Technology News – Gadgets and Digital', metaDescriptionEnglish: 'News on technology, gadgets, the internet and the digital world.' },
  krishi: { englishDescription: 'Farming, farmers, mandi prices and agriculture schemes.', seoTitle: 'कृषि समाचार – खेती और किसान', metaDescription: 'खेती, किसान, मंडी भाव, सिंचाई और कृषि योजनाओं की खबरें।', seoTitleEnglish: 'Agriculture News – Farming and Farmers', metaDescriptionEnglish: 'News on farming, farmers, mandi prices, irrigation and agriculture schemes.' },
  duniya: { englishDescription: 'Major international news.', seoTitle: 'विदेश समाचार – अंतरराष्ट्रीय खबरें', metaDescription: 'दुनिया भर की प्रमुख अंतरराष्ट्रीय खबरें।', seoTitleEnglish: 'International News – World', metaDescriptionEnglish: 'Major international news from around the world.' },
  khel: { englishDescription: 'Cricket, football, local tournaments and sports.', seoTitle: 'खेल समाचार – क्रिकेट और स्थानीय खेल', metaDescription: 'क्रिकेट, फ़ुटबॉल, स्थानीय टूर्नामेंट और खेल जगत की खबरें।', seoTitleEnglish: 'Sports News – Cricket and Local Sports', metaDescriptionEnglish: 'News on cricket, football, local tournaments and sport.' },
  manoranjan: { englishDescription: 'Music, cinema, culture and events.', seoTitle: 'मनोरंजन समाचार – संगीत, कला, संस्कृति', metaDescription: 'संगीत, सिनेमा, लोक कला, संस्कृति और आयोजनों की खबरें।', seoTitleEnglish: 'Entertainment News – Music, Art, Culture', metaDescriptionEnglish: 'News on music, cinema, folk art, culture and events.' },
  samaj: { englishDescription: 'Society, culture and public interest.', seoTitle: 'समाज समाचार', metaDescription: 'समाज, संस्कृति और जनसरोकार की खबरें।', seoTitleEnglish: 'Society News', metaDescriptionEnglish: 'News on society, culture and public interest.' },
  rozgar: { englishDescription: 'Government and private jobs, recruitment and careers.', seoTitle: 'रोज़गार समाचार – नौकरी और भर्ती', metaDescription: 'सरकारी और निजी नौकरियाँ, भर्ती और करियर की खबरें।', seoTitleEnglish: 'Jobs News – Recruitment and Careers', metaDescriptionEnglish: 'News on government and private jobs, recruitment and careers.' },
  paryavaran: { englishDescription: 'Environment, weather and climate.', seoTitle: 'पर्यावरण समाचार', metaDescription: 'पर्यावरण, मौसम और जलवायु से जुड़ी खबरें।', seoTitleEnglish: 'Environment News', metaDescriptionEnglish: 'News on the environment, weather and climate.' },
  vishesh: { englishDescription: 'Special reports, analysis and ground stories.', seoTitle: 'विशेष रिपोर्ट', metaDescription: 'विशेष रिपोर्ट, विश्लेषण और ग्राउंड स्टोरी।', seoTitleEnglish: 'Special Reports', metaDescriptionEnglish: 'Special reports, analysis and ground stories.' },
  jile: { englishDescription: 'News from the districts of Madhya Pradesh.', seoTitle: 'मध्य प्रदेश के जिलों की खबरें', metaDescription: 'भोपाल, इंदौर, जबलपुर, ग्वालियर सहित मध्य प्रदेश के जिलों की खबरें।', seoTitleEnglish: 'Madhya Pradesh District News', metaDescriptionEnglish: 'News from Bhopal, Indore, Jabalpur, Gwalior and other districts of Madhya Pradesh.' },
};

const BASE_CATEGORIES: SeedCategory[] = [
  { name: 'मध्य प्रदेश', slug: 'madhya-pradesh', englishName: 'Madhya Pradesh', navOrder: 1, showOnHome: true, homeOrder: 1, homeLayout: 'lead', homeTitle: 'मध्य प्रदेश', description: 'मध्य प्रदेश की ताज़ा खबरें, सरकार, प्रशासन और जनजीवन से जुड़े समाचार।' },
  { name: 'भारत', slug: 'bharat', englishName: 'India', navOrder: 2, showOnHome: true, homeOrder: 2, homeLayout: 'grid', homeTitle: 'देश', description: 'देश भर की प्रमुख खबरें।' },
  { name: 'राजनीति', slug: 'rajniti', englishName: 'Politics', navOrder: 3, showOnHome: true, homeOrder: 3, homeLayout: 'list', description: 'राजनीति, चुनाव और नीतिगत फ़ैसलों की खबरें।' },
  { name: 'अर्थव्यवस्था', slug: 'arthvyavastha', englishName: 'Business & Economy', navOrder: 4, showOnHome: true, homeOrder: 6, homeLayout: 'list', homeTitle: 'व्यापार और अर्थव्यवस्था', description: 'बाज़ार, कारोबार, बजट और अर्थव्यवस्था की खबरें।' },
  { name: 'शिक्षा', slug: 'shiksha', englishName: 'Education', navOrder: 5, showOnHome: true, homeOrder: 4, homeLayout: 'grid', description: 'स्कूल, कॉलेज, परीक्षा और परिणाम से जुड़ी खबरें।' },
  { name: 'स्वास्थ्य', slug: 'swasthya', englishName: 'Health', navOrder: 6, description: 'स्वास्थ्य, चिकित्सा और जीवनशैली से जुड़ी खबरें।' },
  { name: 'तकनीक', slug: 'takneek', englishName: 'Technology', navOrder: 7, showOnHome: true, homeOrder: 5, homeLayout: 'grid', description: 'टेक्नोलॉजी, गैजेट और डिजिटल दुनिया की खबरें।' },
  { name: 'कृषि', slug: 'krishi', englishName: 'Agriculture', navOrder: 8, showOnHome: true, homeOrder: 7, homeLayout: 'grid', description: 'खेती, किसान, मंडी भाव और कृषि योजनाओं की खबरें।' },
  { name: 'दुनिया', slug: 'duniya', englishName: 'World', navOrder: 9, showOnHome: true, homeOrder: 8, homeLayout: 'grid', homeTitle: 'अंतरराष्ट्रीय', description: 'दुनिया भर की प्रमुख खबरें।' },
  { name: 'समाज', slug: 'samaj', englishName: 'Society', navOrder: 10, description: 'समाज, संस्कृति और जनसरोकार की खबरें।' },
  { name: 'रोज़गार', slug: 'rozgar', englishName: 'Jobs', navOrder: 11, description: 'सरकारी और निजी नौकरियाँ, भर्ती और करियर की खबरें।' },
  { name: 'पर्यावरण', slug: 'paryavaran', englishName: 'Environment', navOrder: 12, description: 'पर्यावरण, मौसम और जलवायु से जुड़ी खबरें।' },
  { name: 'विशेष', slug: 'vishesh', englishName: 'Special', navOrder: 13, description: 'विशेष रिपोर्ट, विश्लेषण और ग्राउंड स्टोरी।' },
  { name: 'जिले', slug: 'jile', englishName: 'Districts', navOrder: 14, description: 'मध्य प्रदेश के जिलों की खबरें।' },
  { name: 'खेल', slug: 'khel', englishName: 'Sports', navOrder: 15, showOnHome: true, homeOrder: 9, homeLayout: 'grid', description: 'क्रिकेट, फ़ुटबॉल, स्थानीय टूर्नामेंट और खेल जगत की खबरें।' },
  { name: 'मनोरंजन', slug: 'manoranjan', englishName: 'Entertainment', navOrder: 16, showOnHome: true, homeOrder: 10, homeLayout: 'grid', description: 'संगीत, सिनेमा, लोक कला, संस्कृति और आयोजनों की खबरें।' },
];

export const CATEGORIES: SeedCategory[] = BASE_CATEGORIES.map((c) => ({ ...c, ...SEO[c.slug] }));

/** Initial district list (children of "जिले"). Add the remaining districts from the admin panel. */
export const DISTRICTS: { name: string; slug: string }[] = [
  { name: 'भोपाल', slug: 'bhopal' },
  { name: 'इंदौर', slug: 'indore' },
  { name: 'जबलपुर', slug: 'jabalpur' },
  { name: 'ग्वालियर', slug: 'gwalior' },
  { name: 'उज्जैन', slug: 'ujjain' },
  { name: 'सागर', slug: 'sagar' },
  { name: 'रीवा', slug: 'rewa' },
  { name: 'सतना', slug: 'satna' },
  { name: 'रतलाम', slug: 'ratlam' },
  { name: 'छिंदवाड़ा', slug: 'chhindwara' },
  { name: 'देवास', slug: 'dewas' },
  { name: 'होशंगाबाद (नर्मदापुरम)', slug: 'narmadapuram' },
];

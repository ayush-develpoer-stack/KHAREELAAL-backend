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
}

export const CATEGORIES: SeedCategory[] = [
  { name: 'मध्य प्रदेश', slug: 'madhya-pradesh', englishName: 'Madhya Pradesh', navOrder: 1, showOnHome: true, homeOrder: 1, homeLayout: 'lead', homeTitle: 'मध्य प्रदेश', description: 'मध्य प्रदेश की ताज़ा खबरें, सरकार, प्रशासन और जनजीवन से जुड़े समाचार।' },
  { name: 'भारत', slug: 'bharat', englishName: 'India', navOrder: 2, showOnHome: true, homeOrder: 2, homeLayout: 'grid', homeTitle: 'देश', description: 'देश भर की प्रमुख खबरें।' },
  { name: 'राजनीति', slug: 'rajniti', englishName: 'Politics', navOrder: 3, showOnHome: true, homeOrder: 3, homeLayout: 'list', description: 'राजनीति, चुनाव और नीतिगत फ़ैसलों की खबरें।' },
  { name: 'अर्थव्यवस्था', slug: 'arthvyavastha', englishName: 'Economy', navOrder: 4, showOnHome: true, homeOrder: 6, homeLayout: 'list', homeTitle: 'व्यापार और अर्थव्यवस्था', description: 'बाज़ार, कारोबार, बजट और अर्थव्यवस्था की खबरें।' },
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
];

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

/**
 * Generates a large, realistic dummy food catalogue as CSV rows in the bulk-import format (utils/productCsv.ts),
 * for load testing, pagination, search, caching and the like. Pure and deterministic: the same count and seed
 * always give the same file, so a dataset can be rebuilt anywhere.
 *
 * Products are base items (e.g. "Toor Dal", "Potato Chips") × flavour × fictional brand, with 1-3 pack sizes
 * each. Prices scale with pack size and brand, and stock, MRP discounts, bestsellers and hidden/draft variants
 * are spread so the data has realistic skew (some out of stock, a few bestsellers, most items cheap).
 * Every SKU starts with "DMY-", so `npm run seed:dummy-food -- --remove` finds them again.
 *
 * Used by scripts/generateDummyCatalog.ts.
 */
import { CSV_COLUMNS, DEFAULT_OPTION_NAME, LIST_SEPARATOR, MAX_IMPORT_ROWS, packLabel, toCsv } from './productCsv.js';

type Unit = 'g' | 'kg' | 'ml' | 'l' | 'pcs';
type Pack = [number, Unit];
/** Per 100 g / 100 ml: kcal, protein, carbohydrates, sugar, fat, saturated fat, sodium (mg). */
type Nutrition = [number, number, number, number, number, number, number];

interface Item {
    name: string;
    hsn: string;
    gst: 0 | 5 | 12 | 18;
    packs: Pack[];
    /** Selling price of the first pack, for a mid-priced brand (INR). */
    price: number;
    shelfLife: string;
    /** "%F" is replaced with the flavour. */
    ingredients: string[];
    benefits?: string[];
    nutrition: Nutrition;
    desc: string;
    /** Each flavour is its own product, e.g. "Masala Potato Chips". */
    flavours?: string[];
}

interface Category {
    name: string;
    code: string;
    items: Item[];
}

const g = (n: number): Pack => [n, 'g'];
const kg = (n: number): Pack => [n, 'kg'];
const ml = (n: number): Pack => [n, 'ml'];
const l = (n: number): Pack => [n, 'l'];
const pcs = (n: number): Pack => [n, 'pcs'];

const PULSE_NUTRITION: Nutrition = [343, 22, 60, 2, 1.5, 0.3, 15];
const MONTHS = (n: number) => `${n} months from packaging`;

export const DUMMY_CATEGORIES: Category[] = [
    {
        name: 'Staples & Grains', code: 'STG', items: [
            { name: 'Basmati Rice', hsn: '1006', gst: 5, packs: [kg(1), kg(5)], price: 140, shelfLife: MONTHS(18), ingredients: ['Aged basmati rice'], benefits: ['Long grain', 'Aged for 12 months'], nutrition: [350, 7.5, 78, 0.1, 0.6, 0.2, 5], desc: 'Long, fluffy grains that stay separate after cooking. Ideal for biryani and pulao.' },
            { name: 'Sona Masoori Rice', hsn: '1006', gst: 5, packs: [kg(1), kg(5), kg(10)], price: 72, shelfLife: MONTHS(12), ingredients: ['Sona masoori rice'], nutrition: [345, 7, 78, 0.1, 0.5, 0.1, 5], desc: 'Light, medium-grain rice for everyday meals.' },
            { name: 'Brown Rice', hsn: '1006', gst: 5, packs: [kg(1)], price: 125, shelfLife: MONTHS(9), ingredients: ['Unpolished brown rice'], benefits: ['High in fibre'], nutrition: [362, 7.5, 76, 0.7, 2.7, 0.5, 4], desc: 'Unpolished whole-grain rice with its nutty bran layer intact.' },
            { name: 'Whole Wheat Atta', hsn: '1101', gst: 5, packs: [kg(1), kg(5), kg(10)], price: 56, shelfLife: MONTHS(4), ingredients: ['Whole wheat'], benefits: ['Stone ground', '100% whole wheat'], nutrition: [340, 12, 70, 0.4, 1.7, 0.3, 2], desc: 'Stone-ground whole wheat flour for soft rotis.' },
            { name: 'Multigrain Atta', hsn: '1101', gst: 5, packs: [kg(1), kg(5)], price: 78, shelfLife: MONTHS(4), ingredients: ['Whole wheat (70%)', 'Soya', 'Oats', 'Maize', 'Ragi', 'Chana dal'], benefits: ['Six grains', 'High in fibre'], nutrition: [345, 13.5, 66, 1.2, 2.8, 0.5, 5], desc: 'Whole wheat blended with soya, oats, maize, ragi and chana.' },
            { name: 'Toor Dal', hsn: '0713', gst: 5, packs: [g(500), kg(1)], price: 92, shelfLife: MONTHS(9), ingredients: ['Unpolished toor dal'], benefits: ['Unpolished', 'High in protein'], nutrition: PULSE_NUTRITION, desc: 'Unpolished split pigeon peas that cook soft for everyday dal.' },
            { name: 'Moong Dal', hsn: '0713', gst: 5, packs: [g(500), kg(1)], price: 82, shelfLife: MONTHS(9), ingredients: ['Split yellow moong'], benefits: ['High in protein', 'Easy to digest'], nutrition: [348, 24, 59, 2, 1.2, 0.3, 15], desc: 'Split, husked moong that cooks quickly. Good for khichdi.' },
            { name: 'Masoor Dal', hsn: '0713', gst: 5, packs: [g(500), kg(1)], price: 66, shelfLife: MONTHS(9), ingredients: ['Split red lentils'], nutrition: [352, 24.6, 60, 2, 1.1, 0.2, 6], desc: 'Split red lentils that cook in minutes.' },
            { name: 'Chana Dal', hsn: '0713', gst: 5, packs: [g(500), kg(1)], price: 56, shelfLife: MONTHS(9), ingredients: ['Split bengal gram'], nutrition: [360, 20, 61, 4, 5.6, 0.6, 24], desc: 'Split bengal gram for dal, halwa and snacks.' },
            { name: 'Urad Dal', hsn: '0713', gst: 5, packs: [g(500), kg(1)], price: 86, shelfLife: MONTHS(9), ingredients: ['Split black gram'], nutrition: [341, 25, 59, 0.5, 1.6, 0.1, 38], desc: 'Split, husked black gram for idli, dosa and dal makhani.' },
            { name: 'Rajma Chitra', hsn: '0713', gst: 5, packs: [g(500), kg(1)], price: 92, shelfLife: MONTHS(12), ingredients: ['Chitra rajma'], benefits: ['High in protein'], nutrition: [333, 23.6, 60, 2.2, 0.8, 0.1, 24], desc: 'Speckled kidney beans that turn creamy when slow cooked.' },
            { name: 'Kabuli Chana', hsn: '0713', gst: 5, packs: [g(500), kg(1)], price: 88, shelfLife: MONTHS(12), ingredients: ['Kabuli chickpeas'], nutrition: [364, 19, 61, 10.7, 6, 0.6, 24], desc: 'Large white chickpeas for chole and salads.' },
            { name: 'Besan', hsn: '1106', gst: 5, packs: [g(500), kg(1)], price: 62, shelfLife: MONTHS(6), ingredients: ['Chana dal flour'], nutrition: [387, 22, 58, 10.8, 6.7, 0.7, 64], desc: 'Fine gram flour for pakoras, kadhi and ladoos.' },
            { name: 'Bombay Rava', hsn: '1103', gst: 5, packs: [g(500), kg(1)], price: 36, shelfLife: MONTHS(6), ingredients: ['Wheat semolina'], nutrition: [360, 12.7, 73, 0.5, 1, 0.2, 1], desc: 'Fine semolina for upma, sheera and rava dosa.' },
            { name: 'Thick Poha', hsn: '1904', gst: 5, packs: [g(500), kg(1)], price: 45, shelfLife: MONTHS(6), ingredients: ['Flattened rice'], nutrition: [346, 6.6, 77, 0.1, 1.2, 0.2, 5], desc: 'Thick flattened rice that stays fluffy in kanda poha.' },
            { name: 'Durum Wheat Pasta', hsn: '1902', gst: 5, packs: [g(500), kg(1)], price: 95, shelfLife: MONTHS(18), ingredients: ['Durum wheat semolina', 'Water'], nutrition: [357, 12.5, 72, 3, 1.5, 0.3, 6], desc: 'Bronze-cut durum wheat pasta that holds sauce well.', flavours: ['Penne', 'Fusilli', 'Spaghetti', 'Macaroni'] },
            { name: 'Instant Noodles', hsn: '1902', gst: 5, packs: [g(280), g(560)], price: 56, shelfLife: MONTHS(9), ingredients: ['Wheat flour', 'Palm oil', 'Salt', '%F seasoning'], nutrition: [455, 8.5, 62, 2.5, 19, 9, 1150], desc: 'Two-minute noodles with a seasoning sachet. Pack of 4.', flavours: ['Masala', 'Chilli Garlic', 'Veg Atta', 'Hakka'] },
            { name: 'Roasted Vermicelli', hsn: '1902', gst: 5, packs: [g(400), g(900)], price: 40, shelfLife: MONTHS(9), ingredients: ['Wheat semolina'], nutrition: [352, 11.5, 75, 1.5, 0.9, 0.2, 10], desc: 'Pre-roasted vermicelli for kheer and upma.' },
            { name: 'White Quinoa', hsn: '1008', gst: 5, packs: [g(500), kg(1)], price: 220, shelfLife: MONTHS(12), ingredients: ['White quinoa'], benefits: ['Complete protein', 'Gluten free'], nutrition: [368, 14, 64, 0, 6, 0.7, 5], desc: 'Pre-washed white quinoa that cooks in 15 minutes.' },
            { name: 'Sugar', hsn: '1701', gst: 5, packs: [kg(1), kg(5)], price: 50, shelfLife: MONTHS(24), ingredients: ['Sugar'], nutrition: [400, 0, 100, 100, 0, 0, 0], desc: 'Fine, free-flowing white sugar.' },
            { name: 'Organic Jaggery Powder', hsn: '1701', gst: 5, packs: [g(500), kg(1)], price: 80, shelfLife: MONTHS(9), ingredients: ['Jaggery'], benefits: ['No chemicals used'], nutrition: [383, 0.4, 98, 85, 0.1, 0, 30], desc: 'Chemical-free jaggery powder that dissolves easily.' },
            { name: 'Iodised Salt', hsn: '2501', gst: 0, packs: [kg(1)], price: 28, shelfLife: MONTHS(24), ingredients: ['Salt', 'Potassium iodate'], nutrition: [0, 0, 0, 0, 0, 0, 38758], desc: 'Free-flowing iodised salt.' }
        ]
    },
    {
        name: 'Breakfast & Spreads', code: 'BRK', items: [
            { name: 'Rolled Oats', hsn: '1104', gst: 5, packs: [g(500), kg(1)], price: 99, shelfLife: MONTHS(9), ingredients: ['Whole grain rolled oats'], benefits: ['High in fibre', '100% whole grain'], nutrition: [389, 13, 66, 1, 7, 1.2, 6], desc: 'Whole grain rolled oats for porridge, overnight oats and baking.' },
            { name: 'Corn Flakes', hsn: '1904', gst: 5, packs: [g(475), g(875)], price: 165, shelfLife: MONTHS(9), ingredients: ['Corn grits (88%)', 'Sugar', 'Salt', 'Malt extract', 'Vitamins and minerals'], nutrition: [378, 7, 84, 8, 0.9, 0.2, 650], desc: 'Crisp, golden corn flakes fortified with iron and vitamins.' },
            { name: 'Muesli', hsn: '1904', gst: 5, packs: [g(500), kg(1)], price: 299, shelfLife: MONTHS(9), ingredients: ['Rolled oats', 'Wheat flakes', 'Corn flakes', '%F', 'Honey'], benefits: ['High in fibre'], nutrition: [380, 10, 69, 18, 6.5, 1.1, 120], desc: 'A crunchy mix of oats, flakes and fruit.', flavours: ['Fruit & Nut', 'Berry Blast', 'No Added Sugar', 'Dark Chocolate'] },
            { name: 'Baked Granola', hsn: '1904', gst: 5, packs: [g(450)], price: 349, shelfLife: MONTHS(6), ingredients: ['Rolled oats', 'Honey', 'Almonds', 'Coconut oil', '%F'], nutrition: [455, 10, 62, 20, 18, 5, 40], desc: 'Slow-baked oat clusters for yoghurt bowls.', flavours: ['Honey Almond', 'Dark Chocolate', 'Cranberry Seeds'] },
            { name: 'Chocolate Wheat Flakes', hsn: '1904', gst: 5, packs: [g(375), g(700)], price: 185, shelfLife: MONTHS(9), ingredients: ['Wheat flour', 'Sugar', 'Cocoa solids (5%)', 'Rice flour'], nutrition: [388, 7.5, 82, 28, 3, 1.2, 220], desc: 'Crunchy chocolate-coated wheat flakes.' },
            { name: 'Peanut Butter', hsn: '2008', gst: 5, packs: [g(340), kg(1)], price: 199, shelfLife: MONTHS(12), ingredients: ['Roasted peanuts (90%)', 'Sugar', 'Salt', '%F'], benefits: ['High in protein', 'No trans fat'], nutrition: [609, 25, 20, 8, 48, 9, 300], desc: 'Made with roasted peanuts, nothing artificial.', flavours: ['Creamy', 'Crunchy', 'Chocolate', 'Unsweetened'] },
            { name: 'Jam', hsn: '2007', gst: 5, packs: [g(200), g(500)], price: 99, shelfLife: MONTHS(12), ingredients: ['Sugar', '%F pulp (45%)', 'Pectin', 'Citric acid'], nutrition: [270, 0.3, 67, 64, 0.1, 0, 20], desc: 'Fruity jam made with real fruit pulp.', flavours: ['Mixed Fruit', 'Strawberry', 'Mango', 'Pineapple'] },
            { name: 'Orange Marmalade', hsn: '2007', gst: 5, packs: [g(450)], price: 165, shelfLife: MONTHS(12), ingredients: ['Sugar', 'Orange pulp and peel (45%)', 'Pectin'], nutrition: [261, 0.3, 65, 62, 0, 0, 12], desc: 'Tangy marmalade with fine-cut orange peel.' },
            { name: 'Raw Forest Honey', hsn: '0409', gst: 5, packs: [g(250), g(500), kg(1)], price: 149, shelfLife: MONTHS(24), ingredients: ['Honey'], benefits: ['Unprocessed', 'NMR tested'], nutrition: [320, 0.3, 80, 78, 0, 0, 4], desc: 'Unfiltered honey from forest hives.' },
            { name: 'Tomato Ketchup', hsn: '2103', gst: 5, packs: [g(500), kg(1)], price: 115, shelfLife: MONTHS(12), ingredients: ['Tomato paste (30%)', 'Sugar', 'Vinegar', 'Salt', 'Spices'], nutrition: [110, 1.2, 26, 24, 0.1, 0, 900], desc: 'Thick tomato ketchup with a sweet and tangy balance.' },
            { name: 'Eggless Mayonnaise', hsn: '2103', gst: 5, packs: [g(250), g(875)], price: 99, shelfLife: MONTHS(6), ingredients: ['Soybean oil', 'Water', 'Milk solids', 'Vinegar', 'Sugar', '%F'], nutrition: [342, 0.8, 9, 5, 34, 5, 620], desc: 'Creamy eggless mayo for sandwiches and dips.', flavours: ['Classic', 'Tandoori', 'Garlic', 'Mint'] },
            { name: 'Hazelnut Cocoa Spread', hsn: '1806', gst: 5, packs: [g(350)], price: 299, shelfLife: MONTHS(12), ingredients: ['Sugar', 'Palm oil', 'Hazelnuts (13%)', 'Cocoa (7%)', 'Milk solids'], nutrition: [539, 6, 57, 56, 31, 10, 40], desc: 'Smooth hazelnut and cocoa spread.' },
            { name: 'Pancake Mix', hsn: '1901', gst: 5, packs: [g(300)], price: 199, shelfLife: MONTHS(9), ingredients: ['Wheat flour', 'Sugar', 'Milk solids', 'Raising agents', '%F'], nutrition: [370, 8, 76, 18, 3.5, 1.5, 650], desc: 'Just add milk for fluffy pancakes.', flavours: ['Classic', 'Chocolate', 'Whole Wheat Banana'] },
            { name: 'Instant Upma Mix', hsn: '2106', gst: 5, packs: [g(200), g(500)], price: 72, shelfLife: MONTHS(6), ingredients: ['Semolina', 'Edible vegetable oil', 'Salt', 'Mustard seeds', 'Curry leaves', 'Green chilli'], nutrition: [410, 10, 65, 2.5, 12, 4, 900], desc: 'Ready in three minutes with hot water.' }
        ]
    },
    {
        name: 'Chips and Namkeens', code: 'CHN', items: [
            { name: 'Potato Chips', hsn: '2005', gst: 5, packs: [g(50), g(150)], price: 25, shelfLife: MONTHS(4), ingredients: ['Potato', 'Edible vegetable oil', '%F seasoning'], nutrition: [544, 6.5, 52, 2.5, 34, 15, 720], desc: 'Thin, crunchy potato chips.', flavours: ['Classic Salted', 'Cream & Onion', 'Masala', 'Tangy Tomato', 'Peri Peri'] },
            { name: 'Kerala Banana Chips', hsn: '2008', gst: 5, packs: [g(200), g(400)], price: 92, shelfLife: MONTHS(3), ingredients: ['Raw banana', 'Coconut oil', 'Salt', '%F'], nutrition: [519, 2.3, 58, 3.5, 33.6, 29, 400], desc: 'Fried in coconut oil, the Kerala way.', flavours: ['Salted', 'Black Pepper'] },
            { name: 'Aloo Bhujia', hsn: '2106', gst: 5, packs: [g(200), g(400), kg(1)], price: 55, shelfLife: MONTHS(4), ingredients: ['Potato', 'Gram flour', 'Edible vegetable oil', 'Moth flour', 'Spices', 'Salt'], nutrition: [580, 10, 45, 2, 40, 18, 850], desc: 'Spicy potato and gram flour sev.' },
            { name: 'Moong Dal Namkeen', hsn: '2106', gst: 5, packs: [g(200), g(400)], price: 55, shelfLife: MONTHS(4), ingredients: ['Moong dal', 'Edible vegetable oil', 'Salt'], nutrition: [510, 23, 45, 1, 26, 12, 640], desc: 'Fried, lightly salted moong dal.' },
            { name: 'Khatta Meetha Mix', hsn: '2106', gst: 5, packs: [g(200), g(400), kg(1)], price: 50, shelfLife: MONTHS(4), ingredients: ['Gram flour', 'Edible vegetable oil', 'Peanuts', 'Raisins', 'Sugar', 'Spices'], nutrition: [520, 12, 55, 15, 28, 13, 700], desc: 'Sweet, sour and spicy namkeen mix.' },
            { name: 'Navratan Mix', hsn: '2106', gst: 5, packs: [g(200), g(400)], price: 55, shelfLife: MONTHS(4), ingredients: ['Gram flour', 'Peanuts', 'Corn flakes', 'Edible vegetable oil', 'Cashew', 'Spices'], nutrition: [535, 13, 50, 6, 31, 14, 760], desc: 'Nine-ingredient festive namkeen mix.' },
            { name: 'Masala Peanuts', hsn: '2008', gst: 5, packs: [g(200), g(400)], price: 45, shelfLife: MONTHS(4), ingredients: ['Peanuts (70%)', 'Gram flour', 'Edible vegetable oil', 'Spices'], nutrition: [560, 22, 30, 3, 40, 7, 620], desc: 'Crunchy coated peanuts with a spicy masala.' },
            { name: 'Tortilla Nachos', hsn: '1904', gst: 5, packs: [g(150)], price: 99, shelfLife: MONTHS(6), ingredients: ['Corn masa', 'Edible vegetable oil', '%F seasoning'], nutrition: [500, 7, 62, 2.5, 25, 11, 600], desc: 'Corn tortilla chips for dips.', flavours: ['Cheese', 'Salsa', 'Peri Peri', 'Sour Cream'] },
            { name: 'Roasted Makhana', hsn: '2008', gst: 5, packs: [g(60), g(120)], price: 149, shelfLife: MONTHS(6), ingredients: ['Fox nuts (80%)', 'Rice bran oil', '%F seasoning'], benefits: ['Roasted, not fried'], nutrition: [420, 9, 68, 3, 13, 3, 620], desc: 'Light, crunchy roasted fox nuts.', flavours: ['Peri Peri', 'Himalayan Salt', 'Cheese & Herbs', 'Pudina'] },
            { name: 'Ribbon Pakoda', hsn: '2106', gst: 5, packs: [g(200)], price: 52, shelfLife: MONTHS(3), ingredients: ['Rice flour', 'Gram flour', 'Edible vegetable oil', 'Chilli', 'Salt'], nutrition: [540, 9, 54, 1, 32, 14, 680], desc: 'Crisp South Indian ribbon pakoda.' },
            { name: 'Khakhra', hsn: '1905', gst: 5, packs: [g(200)], price: 70, shelfLife: MONTHS(3), ingredients: ['Whole wheat flour', 'Edible vegetable oil', '%F', 'Salt'], benefits: ['Roasted, not fried'], nutrition: [430, 12, 64, 1.5, 14, 5, 700], desc: 'Thin, roasted Gujarati khakhra.', flavours: ['Methi', 'Jeera', 'Masala', 'Plain'] },
            { name: 'Ready Popcorn', hsn: '1904', gst: 5, packs: [g(60), g(120)], price: 40, shelfLife: MONTHS(4), ingredients: ['Corn', 'Edible vegetable oil', '%F'], nutrition: [480, 8, 60, 5, 23, 10, 650], desc: 'Ready-to-eat popped corn.', flavours: ['Butter', 'Caramel', 'Cheese'] },
            { name: 'Ajwain Mathri', hsn: '2106', gst: 5, packs: [g(200), g(400)], price: 60, shelfLife: MONTHS(3), ingredients: ['Wheat flour', 'Edible vegetable oil', 'Ajwain', 'Salt'], nutrition: [530, 8, 55, 1.5, 31, 15, 600], desc: 'Flaky mathri with carom seeds.' },
            { name: 'Ratlami Sev', hsn: '2106', gst: 5, packs: [g(200), g(400)], price: 48, shelfLife: MONTHS(4), ingredients: ['Gram flour', 'Edible vegetable oil', 'Clove', 'Black pepper', 'Salt'], nutrition: [565, 14, 46, 1.5, 36, 16, 760], desc: 'Spicy gram flour sev with clove and pepper.' },
            { name: 'Butter Chakli', hsn: '2106', gst: 5, packs: [g(200)], price: 65, shelfLife: MONTHS(3), ingredients: ['Rice flour', 'Urad dal flour', 'Butter', 'Edible vegetable oil', 'Sesame', 'Salt'], nutrition: [520, 8, 58, 1, 28, 12, 550], desc: 'Crunchy spiral chakli made with butter.' }
        ]
    },
    {
        name: 'Biscuits & Bakery', code: 'BIS', items: [
            { name: 'Butter Cookies', hsn: '1905', gst: 5, packs: [g(200), g(400)], price: 149, shelfLife: MONTHS(9), ingredients: ['Wheat flour', 'Butter (22%)', 'Sugar', 'Milk solids', 'Salt'], benefits: ['Made with real butter'], nutrition: [508, 6, 64, 24, 25, 15, 280], desc: 'Crumbly butter cookies baked with real butter.' },
            { name: 'Digestive Biscuits', hsn: '1905', gst: 5, packs: [g(250), g(500)], price: 60, shelfLife: MONTHS(9), ingredients: ['Whole wheat flour (52%)', 'Edible vegetable oil', 'Sugar', 'Wheat bran', 'Salt'], benefits: ['High in fibre'], nutrition: [478, 7.5, 64, 15, 21, 9, 450], desc: 'Lightly sweet whole-wheat biscuits.' },
            { name: 'Marie Biscuits', hsn: '1905', gst: 5, packs: [g(250), g(500)], price: 35, shelfLife: MONTHS(9), ingredients: ['Wheat flour', 'Sugar', 'Edible vegetable oil', 'Milk solids', 'Raising agents'], nutrition: [445, 7, 76, 21, 13, 6, 380], desc: 'Light tea-time biscuits.' },
            { name: 'Cream Biscuits', hsn: '1905', gst: 5, packs: [g(100), g(300)], price: 30, shelfLife: MONTHS(9), ingredients: ['Wheat flour', 'Sugar', 'Edible vegetable oil', '%F cream filling'], nutrition: [490, 5, 70, 36, 21, 10, 250], desc: 'Sandwich biscuits with a creamy filling.', flavours: ['Chocolate', 'Vanilla', 'Orange', 'Strawberry', 'Elaichi'] },
            { name: 'Oat Cookies', hsn: '1905', gst: 5, packs: [g(150), g(300)], price: 99, shelfLife: MONTHS(6), ingredients: ['Rolled oats (30%)', 'Wheat flour', 'Butter', 'Brown sugar', '%F'], nutrition: [470, 7, 65, 25, 20, 9, 300], desc: 'Chewy oat cookies.', flavours: ['Raisin', 'Chocolate Chip', 'Almond'] },
            { name: 'Cashew Cookies', hsn: '1905', gst: 5, packs: [g(200)], price: 99, shelfLife: MONTHS(6), ingredients: ['Wheat flour', 'Butter', 'Sugar', 'Cashew (12%)'], nutrition: [510, 7, 62, 24, 26, 13, 260], desc: 'Rich cookies loaded with cashew pieces.' },
            { name: 'Toast Rusk', hsn: '1905', gst: 5, packs: [g(300), g(600)], price: 60, shelfLife: MONTHS(6), ingredients: ['Wheat flour', 'Sugar', 'Edible vegetable oil', 'Yeast', '%F'], nutrition: [410, 11, 74, 16, 8, 3.5, 330], desc: 'Double-baked crunchy rusk for tea.', flavours: ['Elaichi', 'Plain', 'Suji', 'Whole Wheat'] },
            { name: 'Whole Wheat Bread', hsn: '1905', gst: 0, packs: [g(400)], price: 50, shelfLife: '4 days from manufacture', ingredients: ['Whole wheat flour (60%)', 'Wheat flour', 'Water', 'Yeast', 'Sugar', 'Salt'], benefits: ['High in fibre'], nutrition: [247, 9, 46, 5, 3.4, 0.8, 450], desc: 'Soft sliced bread made with whole wheat flour.' },
            { name: 'Multigrain Bread', hsn: '1905', gst: 0, packs: [g(400)], price: 60, shelfLife: '4 days from manufacture', ingredients: ['Wheat flour', 'Oats', 'Flax seeds', 'Sunflower seeds', 'Yeast', 'Salt'], nutrition: [260, 10, 44, 4.5, 5, 1, 430], desc: 'Seeded bread with oats and flax.' },
            { name: 'Pav Buns', hsn: '1905', gst: 0, packs: [pcs(6), pcs(12)], price: 40, shelfLife: '3 days from manufacture', ingredients: ['Wheat flour', 'Water', 'Sugar', 'Yeast', 'Butter', 'Salt'], nutrition: [280, 8.5, 52, 6, 4, 1.8, 480], desc: 'Soft, buttery pav for pav bhaji and vada pav.' },
            { name: 'Burger Buns', hsn: '1905', gst: 0, packs: [pcs(4)], price: 45, shelfLife: '3 days from manufacture', ingredients: ['Wheat flour', 'Water', 'Sugar', 'Yeast', 'Sesame seeds', 'Salt'], nutrition: [275, 9, 50, 7, 4.2, 1.5, 470], desc: 'Sesame-topped burger buns.' },
            { name: 'Fruit Cake', hsn: '1905', gst: 5, packs: [g(250)], price: 120, shelfLife: '30 days from manufacture', ingredients: ['Wheat flour', 'Sugar', 'Eggs', 'Tutti frutti', 'Butter', '%F'], nutrition: [380, 5, 56, 34, 15, 6, 260], desc: 'Moist tea-time cake.', flavours: ['Classic', 'Choco Chip', 'Plum'] },
            { name: 'Cup Cakes', hsn: '1905', gst: 5, packs: [pcs(6)], price: 90, shelfLife: '30 days from manufacture', ingredients: ['Wheat flour', 'Sugar', 'Edible vegetable oil', 'Milk solids', '%F'], nutrition: [400, 5, 55, 32, 18, 7, 280], desc: 'Soft individually wrapped cup cakes.', flavours: ['Chocolate', 'Vanilla', 'Red Velvet'] },
            { name: 'Salted Crackers', hsn: '1905', gst: 5, packs: [g(200)], price: 40, shelfLife: MONTHS(9), ingredients: ['Wheat flour', 'Edible vegetable oil', 'Salt', 'Yeast'], nutrition: [470, 8.5, 68, 5, 18, 8, 900], desc: 'Crisp, salted crackers.' },
            { name: 'Jeera Cookies', hsn: '1905', gst: 5, packs: [g(200)], price: 60, shelfLife: MONTHS(6), ingredients: ['Wheat flour', 'Butter', 'Sugar', 'Cumin (2%)', 'Salt'], nutrition: [500, 7, 62, 12, 25, 12, 500], desc: 'Savoury-sweet cookies with roasted cumin.' },
            { name: 'Walnut Brownies', hsn: '1905', gst: 5, packs: [pcs(4)], price: 160, shelfLife: '20 days from manufacture', ingredients: ['Dark chocolate', 'Sugar', 'Butter', 'Wheat flour', 'Walnuts (8%)'], nutrition: [450, 6, 52, 38, 24, 11, 180], desc: 'Fudgy chocolate brownies with walnuts.' }
        ]
    },
    {
        name: 'Drinks', code: 'DRK', items: [
            { name: 'Assam CTC Tea', hsn: '0902', gst: 5, packs: [g(250), g(500), kg(1)], price: 130, shelfLife: MONTHS(18), ingredients: ['Black tea'], nutrition: [0, 0, 0, 0, 0, 0, 0], desc: 'Strong, malty Assam tea for a bold cup of chai.' },
            { name: 'Green Tea Bags', hsn: '0902', gst: 5, packs: [pcs(25), pcs(100)], price: 160, shelfLife: MONTHS(18), ingredients: ['Green tea', '%F'], benefits: ['Rich in antioxidants'], nutrition: [0, 0, 0, 0, 0, 0, 0], desc: 'Whole-leaf green tea in pyramid bags.', flavours: ['Classic', 'Tulsi', 'Lemon Honey', 'Mint'] },
            { name: 'Masala Chai Blend', hsn: '0902', gst: 5, packs: [g(250)], price: 180, shelfLife: MONTHS(12), ingredients: ['Black tea', 'Ginger', 'Cardamom', 'Cinnamon', 'Clove', 'Black pepper'], nutrition: [0, 0, 0, 0, 0, 0, 0], desc: 'Black tea blended with whole spices.' },
            { name: 'Instant Coffee', hsn: '2101', gst: 5, packs: [g(50), g(100), g(200)], price: 190, shelfLife: MONTHS(24), ingredients: ['Coffee'], nutrition: [350, 12, 74, 0, 0.5, 0.2, 50], desc: 'Freeze-dried instant coffee.' },
            { name: 'Filter Coffee', hsn: '0901', gst: 5, packs: [g(200), g(500)], price: 165, shelfLife: MONTHS(12), ingredients: ['Coffee (80%)', 'Chicory (20%)'], nutrition: [0, 0, 0, 0, 0, 0, 0], desc: 'South Indian coffee-chicory blend for the drip filter.' },
            { name: 'Juice', hsn: '2009', gst: 5, packs: [ml(200), l(1)], price: 30, shelfLife: MONTHS(9), ingredients: ['Water', '%F juice concentrate', 'Sugar', 'Acidity regulator'], nutrition: [55, 0.3, 13.5, 13, 0, 0, 10], desc: 'Fruit juice with no added colours.', flavours: ['Mango', 'Mixed Fruit', 'Orange', 'Guava', 'Litchi', 'Apple'] },
            { name: 'Tender Coconut Water', hsn: '2202', gst: 5, packs: [ml(200), l(1)], price: 45, shelfLife: MONTHS(9), ingredients: ['Tender coconut water'], benefits: ['No added sugar', 'Natural electrolytes'], nutrition: [19, 0, 4.5, 4.2, 0, 0, 25], desc: 'Pure tender coconut water.' },
            { name: 'Lemonade', hsn: '2202', gst: 5, packs: [ml(300), l(1)], price: 40, shelfLife: MONTHS(6), ingredients: ['Water', 'Sugar', 'Lemon juice (5%)', '%F'], nutrition: [42, 0, 10.5, 10.2, 0, 0, 15], desc: 'Refreshing lemonade.', flavours: ['Classic', 'Mint', 'Ginger'] },
            { name: 'Cold Coffee', hsn: '2202', gst: 5, packs: [ml(200)], price: 45, shelfLife: MONTHS(6), ingredients: ['Milk (85%)', 'Sugar', 'Coffee', '%F'], nutrition: [75, 3, 11, 10, 2, 1.3, 45], desc: 'Chilled ready-to-drink coffee.', flavours: ['Classic', 'Hazelnut', 'Mocha', 'Caramel'] },
            { name: 'Packaged Drinking Water', hsn: '2201', gst: 5, packs: [l(1), l(2)], price: 20, shelfLife: MONTHS(6), ingredients: ['Treated water', 'Minerals'], nutrition: [0, 0, 0, 0, 0, 0, 2], desc: 'Purified water with added minerals.' },
            { name: 'Rose Sharbat', hsn: '2106', gst: 5, packs: [ml(750)], price: 150, shelfLife: MONTHS(12), ingredients: ['Sugar', 'Water', 'Rose extract', 'Kewra'], nutrition: [270, 0, 67, 66, 0, 0, 10], desc: 'Rose syrup for sharbat and falooda. Dilute 1:5.' },
            { name: 'Malt Drink Powder', hsn: '1901', gst: 5, packs: [g(500), kg(1)], price: 260, shelfLife: MONTHS(12), ingredients: ['Malt extract', 'Milk solids', 'Sugar', 'Cocoa', 'Vitamins and minerals'], nutrition: [385, 9, 78, 38, 3, 1.5, 250], desc: 'Malted milk drink powder with vitamins.', flavours: ['Chocolate', 'Classic', 'Kesar Badam'] }
        ]
    },
    {
        name: 'Dry Fruits & Nuts', code: 'DFN', items: [
            { name: 'California Almonds', hsn: '0802', gst: 5, packs: [g(250), g(500), kg(1)], price: 280, shelfLife: MONTHS(9), ingredients: ['Almonds'], benefits: ['Rich in vitamin E'], nutrition: [579, 21, 22, 4.4, 50, 3.8, 1], desc: 'Crunchy, hand-sorted whole almonds.' },
            { name: 'Cashews W320', hsn: '0801', gst: 5, packs: [g(250), g(500), kg(1)], price: 265, shelfLife: MONTHS(9), ingredients: ['Cashew kernels'], nutrition: [553, 18, 30, 6, 44, 7.8, 12], desc: 'Whole W320-grade cashews.' },
            { name: 'Walnut Kernels', hsn: '0802', gst: 5, packs: [g(250), g(500)], price: 420, shelfLife: MONTHS(6), ingredients: ['Walnut kernels'], benefits: ['Rich in omega-3'], nutrition: [654, 15, 14, 2.6, 65, 6, 2], desc: 'Light-coloured walnut halves.' },
            { name: 'Roasted Pistachios', hsn: '0802', gst: 5, packs: [g(200), g(400)], price: 380, shelfLife: MONTHS(9), ingredients: ['Pistachios', 'Salt'], nutrition: [567, 21, 28, 7.7, 45, 5.6, 420], desc: 'Salted, roasted in-shell pistachios.' },
            { name: 'Golden Raisins', hsn: '0806', gst: 5, packs: [g(250), g(500)], price: 120, shelfLife: MONTHS(9), ingredients: ['Raisins'], nutrition: [299, 3, 79, 59, 0.5, 0, 11], desc: 'Plump, seedless golden raisins.' },
            { name: 'Black Raisins', hsn: '0806', gst: 5, packs: [g(250)], price: 145, shelfLife: MONTHS(9), ingredients: ['Black raisins'], nutrition: [296, 2.5, 78, 59, 0.5, 0, 26], desc: 'Seedless black raisins.' },
            { name: 'Dried Figs', hsn: '0804', gst: 5, packs: [g(250)], price: 450, shelfLife: MONTHS(9), ingredients: ['Dried figs'], benefits: ['High in fibre'], nutrition: [249, 3.3, 64, 48, 0.9, 0.1, 10], desc: 'Soft, sun-dried anjeer.' },
            { name: 'Seedless Dates', hsn: '0804', gst: 5, packs: [g(500), kg(1)], price: 180, shelfLife: MONTHS(9), ingredients: ['Dates'], nutrition: [282, 2.5, 75, 63, 0.4, 0, 2], desc: 'Soft, pitted dates.' },
            { name: 'Dried Apricots', hsn: '0813', gst: 5, packs: [g(200)], price: 300, shelfLife: MONTHS(9), ingredients: ['Apricots'], nutrition: [241, 3.4, 63, 53, 0.5, 0, 10], desc: 'Tangy-sweet dried apricots.' },
            { name: 'Mixed Dry Fruits', hsn: '0813', gst: 5, packs: [g(250), g(500)], price: 320, shelfLife: MONTHS(6), ingredients: ['Almonds', 'Cashews', 'Raisins', 'Pistachios', 'Walnuts'], nutrition: [520, 15, 38, 20, 36, 4, 10], desc: 'A mix of five dry fruits.' },
            { name: 'Chia Seeds', hsn: '1207', gst: 5, packs: [g(200), g(500)], price: 150, shelfLife: MONTHS(12), ingredients: ['Chia seeds'], benefits: ['Rich in omega-3', 'High in fibre'], nutrition: [486, 17, 42, 0, 31, 3.3, 16], desc: 'Raw chia seeds for puddings and smoothies.' },
            { name: 'Flax Seeds', hsn: '1204', gst: 5, packs: [g(250), g(500)], price: 80, shelfLife: MONTHS(12), ingredients: ['Flax seeds'], nutrition: [534, 18, 29, 1.6, 42, 3.7, 30], desc: 'Raw brown flax seeds.' },
            { name: 'Pumpkin Seeds', hsn: '1207', gst: 5, packs: [g(200)], price: 220, shelfLife: MONTHS(9), ingredients: ['Pumpkin seeds'], nutrition: [559, 30, 11, 1.4, 49, 8.7, 7], desc: 'Raw, hulled pumpkin seeds.' },
            { name: 'Sunflower Seeds', hsn: '1206', gst: 5, packs: [g(200)], price: 140, shelfLife: MONTHS(9), ingredients: ['Sunflower seeds'], nutrition: [584, 21, 20, 2.6, 51, 4.5, 9], desc: 'Raw, hulled sunflower seeds.' },
            { name: 'Trail Mix', hsn: '0813', gst: 5, packs: [g(200)], price: 249, shelfLife: MONTHS(6), ingredients: ['Almonds', 'Cashews', 'Pumpkin seeds', 'Raisins', '%F'], nutrition: [510, 15, 42, 22, 32, 5, 40], desc: 'Nuts, seeds and berries for the trail.', flavours: ['Classic', 'Berry', 'Chocolate'] },
            { name: 'Raw Makhana', hsn: '0802', gst: 5, packs: [g(100), g(250)], price: 165, shelfLife: MONTHS(9), ingredients: ['Fox nuts'], nutrition: [347, 9.7, 77, 0, 0.1, 0, 1], desc: 'Large, white fox nuts for roasting.' }
        ]
    },
    {
        name: 'Farms and Dairy', code: 'DRY', items: [
            { name: 'Toned Milk', hsn: '0401', gst: 0, packs: [ml(500), l(1)], price: 28, shelfLife: '2 days, keep refrigerated', ingredients: ['Toned milk'], nutrition: [58, 3.1, 4.7, 4.7, 3, 1.9, 44], desc: 'Pasteurised toned milk, 3% fat.' },
            { name: 'Full Cream Milk', hsn: '0401', gst: 0, packs: [ml(500), l(1)], price: 34, shelfLife: '2 days, keep refrigerated', ingredients: ['Full cream milk'], nutrition: [88, 3.2, 4.8, 4.8, 6, 4, 45], desc: 'Pasteurised full cream milk, 6% fat.' },
            { name: 'Fresh Curd', hsn: '0403', gst: 5, packs: [g(400), kg(1)], price: 45, shelfLife: '7 days, keep refrigerated', ingredients: ['Pasteurised toned milk', 'Active cultures'], nutrition: [60, 3.1, 4.6, 4.6, 3.1, 2, 46], desc: 'Thick, set curd made from toned milk.' },
            { name: 'Greek Yogurt', hsn: '0403', gst: 5, packs: [g(100), g(400)], price: 60, shelfLife: '20 days, keep refrigerated', ingredients: ['Milk', 'Milk solids', 'Active cultures', '%F'], benefits: ['High in protein'], nutrition: [95, 9, 8, 7, 3, 2, 40], desc: 'Strained, high-protein yoghurt.', flavours: ['Plain', 'Blueberry', 'Mango', 'Strawberry'] },
            { name: 'Malai Paneer', hsn: '0406', gst: 5, packs: [g(200), g(500)], price: 95, shelfLife: '10 days, keep refrigerated', ingredients: ['Milk', 'Citric acid'], benefits: ['High in protein'], nutrition: [290, 18, 3, 3, 23, 15, 25], desc: 'Soft, fresh paneer block.' },
            { name: 'Salted Butter', hsn: '0405', gst: 5, packs: [g(100), g(500)], price: 60, shelfLife: MONTHS(12), ingredients: ['Butter', 'Salt'], nutrition: [722, 0.5, 0.5, 0.5, 80, 51, 580], desc: 'Creamy salted table butter.' },
            { name: 'Cheese Slices', hsn: '0406', gst: 5, packs: [g(200), g(400)], price: 140, shelfLife: MONTHS(6), ingredients: ['Cheese', 'Water', 'Milk solids', 'Emulsifiers', 'Salt'], nutrition: [300, 18, 4, 2, 24, 16, 1200], desc: 'Processed cheese slices for sandwiches.' },
            { name: 'Mozzarella Cheese', hsn: '0406', gst: 5, packs: [g(200), g(400)], price: 160, shelfLife: MONTHS(6), ingredients: ['Pasteurised milk', 'Salt', 'Microbial rennet'], nutrition: [300, 22, 2, 1, 22, 13, 620], desc: 'Diced mozzarella that melts and stretches.' },
            { name: 'Cheese Spread', hsn: '0406', gst: 5, packs: [g(200)], price: 120, shelfLife: MONTHS(6), ingredients: ['Cheese', 'Water', 'Milk solids', 'Salt', '%F'], nutrition: [270, 9, 8, 3, 22, 14, 1100], desc: 'Creamy cheese spread.', flavours: ['Plain', 'Garlic & Herbs', 'Pepper', 'Jalapeno'] },
            { name: 'Fresh Cream', hsn: '0401', gst: 5, packs: [ml(250), l(1)], price: 70, shelfLife: MONTHS(4), ingredients: ['Milk fat (25%)', 'Milk solids'], nutrition: [245, 2.5, 3.5, 3.5, 25, 16, 40], desc: 'Low-fat cooking cream.' },
            { name: 'Masala Chaas', hsn: '0403', gst: 5, packs: [ml(200), ml(500)], price: 15, shelfLife: '7 days, keep refrigerated', ingredients: ['Toned milk curd', 'Water', 'Salt', 'Cumin', 'Ginger', 'Green chilli'], nutrition: [24, 1.2, 2, 2, 1.2, 0.8, 200], desc: 'Spiced buttermilk.' },
            { name: 'Lassi', hsn: '0403', gst: 5, packs: [ml(200)], price: 25, shelfLife: '15 days, keep refrigerated', ingredients: ['Toned milk curd', 'Sugar', '%F'], nutrition: [95, 2.8, 15, 14, 2.6, 1.7, 40], desc: 'Thick, sweet lassi.', flavours: ['Sweet', 'Mango', 'Rose', 'Kesar'] },
            { name: 'Brown Eggs', hsn: '0407', gst: 0, packs: [pcs(6), pcs(12)], price: 66, shelfLife: '21 days from laying', ingredients: ['Eggs'], benefits: ['High in protein'], nutrition: [143, 12.6, 0.7, 0.4, 9.5, 3.1, 140], desc: 'Farm-fresh brown eggs.' },
            { name: 'White Eggs', hsn: '0407', gst: 0, packs: [pcs(6), pcs(12), pcs(30)], price: 45, shelfLife: '21 days from laying', ingredients: ['Eggs'], benefits: ['High in protein'], nutrition: [143, 12.6, 0.7, 0.4, 9.5, 3.1, 140], desc: 'Fresh table eggs.' },
            { name: 'Flavoured Milk', hsn: '2202', gst: 5, packs: [ml(180)], price: 30, shelfLife: MONTHS(6), ingredients: ['Toned milk', 'Sugar', '%F'], nutrition: [85, 3, 12.5, 12, 2.8, 1.8, 50], desc: 'Chilled flavoured milk.', flavours: ['Kesar Badam', 'Chocolate', 'Strawberry', 'Elaichi'] }
        ]
    },
    {
        name: 'Fats & Oils', code: 'OIL', items: [
            { name: 'Desi Cow Ghee', hsn: '0405', gst: 5, packs: [ml(500), l(1)], price: 330, shelfLife: MONTHS(12), ingredients: ['Cow milk fat'], benefits: ['Made by the bilona method'], nutrition: [897, 0, 0, 0, 99.7, 62, 0], desc: 'Granular ghee made from cow milk.' },
            { name: 'Buffalo Ghee', hsn: '0405', gst: 5, packs: [ml(500), l(1)], price: 300, shelfLife: MONTHS(12), ingredients: ['Milk fat'], nutrition: [897, 0, 0, 0, 99.7, 64, 0], desc: 'Rich, aromatic ghee.' },
            { name: 'Cold Pressed Mustard Oil', hsn: '1514', gst: 5, packs: [l(1), l(5)], price: 190, shelfLife: MONTHS(9), ingredients: ['Mustard oil'], benefits: ['Kachi ghani'], nutrition: [884, 0, 0, 0, 100, 12, 0], desc: 'Pungent, cold-pressed kachi ghani mustard oil.' },
            { name: 'Refined Sunflower Oil', hsn: '1512', gst: 5, packs: [l(1), l(5)], price: 160, shelfLife: MONTHS(9), ingredients: ['Refined sunflower oil', 'Vitamins A and D'], nutrition: [884, 0, 0, 0, 100, 10, 0], desc: 'Light, fortified sunflower oil.' },
            { name: 'Groundnut Oil', hsn: '1508', gst: 5, packs: [l(1), l(5)], price: 210, shelfLife: MONTHS(9), ingredients: ['Groundnut oil'], nutrition: [884, 0, 0, 0, 100, 17, 0], desc: 'Filtered groundnut oil for deep frying.' },
            { name: 'Rice Bran Oil', hsn: '1515', gst: 5, packs: [l(1), l(5)], price: 165, shelfLife: MONTHS(9), ingredients: ['Refined rice bran oil'], benefits: ['Contains oryzanol'], nutrition: [884, 0, 0, 0, 100, 20, 0], desc: 'Light rice bran oil with natural oryzanol.' },
            { name: 'Extra Virgin Olive Oil', hsn: '1509', gst: 5, packs: [ml(250), ml(500), l(1)], price: 450, shelfLife: MONTHS(18), ingredients: ['Extra virgin olive oil'], nutrition: [884, 0, 0, 0, 100, 14, 0], desc: 'First cold-pressed olive oil for dressings.' },
            { name: 'Virgin Coconut Oil', hsn: '1513', gst: 5, packs: [ml(250), ml(500)], price: 220, shelfLife: MONTHS(12), ingredients: ['Virgin coconut oil'], nutrition: [862, 0, 0, 0, 100, 87, 0], desc: 'Cold-pressed oil from fresh coconut milk.' },
            { name: 'Gingelly Oil', hsn: '1515', gst: 5, packs: [ml(500), l(1)], price: 220, shelfLife: MONTHS(9), ingredients: ['Sesame oil'], nutrition: [884, 0, 0, 0, 100, 14, 0], desc: 'Wood-pressed sesame oil.' },
            { name: 'Soybean Oil', hsn: '1507', gst: 5, packs: [l(1), l(5)], price: 150, shelfLife: MONTHS(9), ingredients: ['Refined soybean oil'], nutrition: [884, 0, 0, 0, 100, 15, 0], desc: 'Refined soybean oil for everyday cooking.' }
        ]
    },
    {
        name: 'Spices and Masalas', code: 'SPC', items: [
            { name: 'Turmeric Powder', hsn: '0910', gst: 5, packs: [g(100), g(200), g(500)], price: 36, shelfLife: MONTHS(12), ingredients: ['Turmeric'], nutrition: [312, 9.7, 67, 3.2, 3.3, 1.8, 27], desc: 'Bright turmeric with high curcumin.' },
            { name: 'Red Chilli Powder', hsn: '0904', gst: 5, packs: [g(100), g(200), g(500)], price: 45, shelfLife: MONTHS(12), ingredients: ['Red chilli'], nutrition: [282, 13.5, 50, 7, 14, 2.5, 91], desc: 'Hot red chilli powder.' },
            { name: 'Kashmiri Chilli Powder', hsn: '0904', gst: 5, packs: [g(100), g(200)], price: 65, shelfLife: MONTHS(12), ingredients: ['Kashmiri red chilli'], nutrition: [282, 13, 50, 7, 14, 2.5, 90], desc: 'Mild chilli powder for a deep red colour.' },
            { name: 'Coriander Powder', hsn: '0909', gst: 5, packs: [g(100), g(200), g(500)], price: 35, shelfLife: MONTHS(12), ingredients: ['Coriander'], nutrition: [298, 12, 55, 0, 18, 1, 35], desc: 'Fragrant ground coriander.' },
            { name: 'Cumin Seeds', hsn: '0909', gst: 5, packs: [g(100), g(200)], price: 72, shelfLife: MONTHS(12), ingredients: ['Cumin'], nutrition: [375, 18, 44, 2.3, 22, 1.5, 168], desc: 'Bold, aromatic jeera.' },
            { name: 'Garam Masala', hsn: '0910', gst: 5, packs: [g(50), g(100)], price: 70, shelfLife: MONTHS(12), ingredients: ['Coriander', 'Cumin', 'Black pepper', 'Cardamom', 'Cinnamon', 'Clove', 'Nutmeg'], nutrition: [380, 14, 45, 2, 15, 2, 90], desc: 'A warm blend of whole roasted spices.' },
            { name: 'Kitchen King Masala', hsn: '0910', gst: 5, packs: [g(100)], price: 75, shelfLife: MONTHS(12), ingredients: ['Coriander', 'Cumin', 'Chilli', 'Turmeric', 'Fenugreek', 'Salt'], nutrition: [340, 13, 42, 3, 12, 1.5, 3000], desc: 'All-purpose masala for vegetables and curries.' },
            { name: 'Chole Masala', hsn: '0910', gst: 5, packs: [g(100)], price: 70, shelfLife: MONTHS(12), ingredients: ['Coriander', 'Dried mango', 'Pomegranate seeds', 'Chilli', 'Salt'], nutrition: [330, 12, 45, 4, 10, 1.4, 4200], desc: 'Tangy masala for Punjabi chole.' },
            { name: 'Pav Bhaji Masala', hsn: '0910', gst: 5, packs: [g(100)], price: 70, shelfLife: MONTHS(12), ingredients: ['Coriander', 'Chilli', 'Dried mango', 'Cumin', 'Fennel', 'Salt'], nutrition: [330, 12, 46, 5, 10, 1.4, 3800], desc: 'Street-style pav bhaji masala.' },
            { name: 'Sambar Powder', hsn: '0910', gst: 5, packs: [g(100), g(200)], price: 65, shelfLife: MONTHS(12), ingredients: ['Coriander', 'Chilli', 'Toor dal', 'Fenugreek', 'Curry leaves', 'Asafoetida'], nutrition: [320, 15, 44, 2, 9, 1.2, 40], desc: 'Roasted South Indian sambar powder.' },
            { name: 'Biryani Masala', hsn: '0910', gst: 5, packs: [g(50), g(100)], price: 80, shelfLife: MONTHS(12), ingredients: ['Coriander', 'Star anise', 'Mace', 'Cardamom', 'Cinnamon', 'Bay leaf', 'Salt'], nutrition: [360, 11, 48, 3, 14, 2, 2500], desc: 'Aromatic masala for dum biryani.' },
            { name: 'Chaat Masala', hsn: '0910', gst: 5, packs: [g(100)], price: 65, shelfLife: MONTHS(12), ingredients: ['Black salt', 'Dried mango', 'Cumin', 'Black pepper', 'Mint'], nutrition: [180, 6, 30, 5, 4, 0.5, 15000], desc: 'Tangy sprinkle for fruit, salads and chaat.' },
            { name: 'Black Pepper', hsn: '0904', gst: 5, packs: [g(100), g(200)], price: 120, shelfLife: MONTHS(18), ingredients: ['Black pepper'], nutrition: [251, 10, 64, 0.6, 3.3, 1.4, 20], desc: 'Bold Malabar peppercorns.' },
            { name: 'Green Cardamom', hsn: '0908', gst: 5, packs: [g(50), g(100)], price: 250, shelfLife: MONTHS(18), ingredients: ['Green cardamom'], nutrition: [311, 11, 68, 0, 6.7, 0.7, 18], desc: 'Bold 8 mm green cardamom pods.' },
            { name: 'Whole Cloves', hsn: '0907', gst: 5, packs: [g(50)], price: 110, shelfLife: MONTHS(18), ingredients: ['Cloves'], nutrition: [274, 6, 66, 2.4, 13, 4, 277], desc: 'Hand-picked whole cloves.' },
            { name: 'Kasuri Methi', hsn: '1211', gst: 5, packs: [g(25), g(100)], price: 40, shelfLife: MONTHS(12), ingredients: ['Dried fenugreek leaves'], nutrition: [323, 23, 58, 0, 6.4, 1.5, 67], desc: 'Sun-dried fenugreek leaves.' },
            { name: 'Compounded Hing', hsn: '1301', gst: 5, packs: [g(50), g(100)], price: 90, shelfLife: MONTHS(18), ingredients: ['Asafoetida', 'Wheat flour', 'Gum arabic'], nutrition: [297, 4, 68, 0, 1, 0.3, 30], desc: 'Strong compounded asafoetida.' },
            { name: 'Mustard Seeds', hsn: '1207', gst: 5, packs: [g(100), g(200)], price: 30, shelfLife: MONTHS(12), ingredients: ['Black mustard seeds'], nutrition: [508, 26, 28, 6.8, 36, 2, 13], desc: 'Small black mustard seeds for tadka.' },
            { name: 'Fennel Seeds', hsn: '0909', gst: 5, packs: [g(100), g(200)], price: 50, shelfLife: MONTHS(12), ingredients: ['Fennel seeds'], nutrition: [345, 16, 52, 0, 15, 0.5, 88], desc: 'Sweet, green Lucknowi saunf.' }
        ]
    },
    {
        name: 'Sweets & Chocolates', code: 'SWT', items: [
            { name: 'Dark Chocolate', hsn: '1806', gst: 5, packs: [g(100)], price: 150, shelfLife: MONTHS(12), ingredients: ['Cocoa mass', 'Sugar', 'Cocoa butter', '%F'], nutrition: [580, 9, 36, 24, 43, 26, 10], desc: 'Single-origin dark chocolate bar.', flavours: ['70% Cocoa', '55% Cocoa', 'Orange Peel', 'Sea Salt', 'Roasted Almond'] },
            { name: 'Milk Chocolate', hsn: '1806', gst: 5, packs: [g(50), g(100)], price: 80, shelfLife: MONTHS(12), ingredients: ['Sugar', 'Milk solids', 'Cocoa butter', 'Cocoa mass', '%F'], nutrition: [540, 7.5, 58, 54, 30, 18, 90], desc: 'Creamy milk chocolate bar.', flavours: ['Classic', 'Fruit & Nut', 'Hazelnut', 'Caramel'] },
            { name: 'White Chocolate', hsn: '1806', gst: 5, packs: [g(100)], price: 110, shelfLife: MONTHS(12), ingredients: ['Sugar', 'Cocoa butter', 'Milk solids', 'Vanilla'], nutrition: [560, 6, 58, 58, 33, 20, 95], desc: 'Smooth white chocolate.' },
            { name: 'Kaju Katli', hsn: '2106', gst: 5, packs: [g(250), g(500)], price: 280, shelfLife: '30 days from manufacture', ingredients: ['Cashew (50%)', 'Sugar', 'Ghee', 'Silver leaf'], nutrition: [480, 10, 58, 48, 24, 5, 10], desc: 'Diamond-cut cashew fudge.' },
            { name: 'Soan Papdi', hsn: '2106', gst: 5, packs: [g(250), g(500)], price: 90, shelfLife: MONTHS(6), ingredients: ['Sugar', 'Gram flour', 'Ghee', 'Cardamom', 'Pistachio'], nutrition: [510, 6, 62, 42, 27, 13, 20], desc: 'Flaky, melt-in-the-mouth soan papdi.' },
            { name: 'Rasgulla Tin', hsn: '2106', gst: 5, packs: [kg(1)], price: 220, shelfLife: MONTHS(9), ingredients: ['Sugar syrup', 'Chhena (40%)'], nutrition: [186, 4, 40, 38, 2, 1.2, 15], desc: 'Spongy rasgullas in light sugar syrup.' },
            { name: 'Gulab Jamun Tin', hsn: '2106', gst: 5, packs: [kg(1)], price: 230, shelfLife: MONTHS(9), ingredients: ['Sugar syrup', 'Khoa', 'Wheat flour', 'Ghee'], nutrition: [300, 4, 50, 42, 10, 6, 20], desc: 'Soft gulab jamuns in cardamom syrup.' },
            { name: 'Besan Ladoo', hsn: '2106', gst: 5, packs: [g(250), g(500)], price: 160, shelfLife: '20 days from manufacture', ingredients: ['Gram flour', 'Ghee', 'Sugar', 'Cardamom'], nutrition: [480, 9, 55, 35, 25, 14, 20], desc: 'Roasted gram flour ladoos made in ghee.' },
            { name: 'Motichoor Ladoo', hsn: '2106', gst: 5, packs: [g(250), g(500)], price: 170, shelfLife: '15 days from manufacture', ingredients: ['Gram flour', 'Sugar', 'Ghee', 'Melon seeds'], nutrition: [450, 6, 62, 42, 20, 10, 25], desc: 'Fine boondi ladoos.' },
            { name: 'Peanut Chikki', hsn: '1704', gst: 5, packs: [g(100), g(250)], price: 40, shelfLife: MONTHS(4), ingredients: ['Peanuts (55%)', 'Jaggery'], nutrition: [500, 15, 50, 38, 27, 5, 15], desc: 'Crunchy peanut and jaggery bars.' },
            { name: 'Til Chikki', hsn: '1704', gst: 5, packs: [g(100)], price: 50, shelfLife: MONTHS(4), ingredients: ['Sesame seeds (55%)', 'Jaggery'], nutrition: [510, 12, 52, 40, 28, 4, 20], desc: 'Thin sesame and jaggery chikki.' },
            { name: 'Mysore Pak', hsn: '2106', gst: 5, packs: [g(250)], price: 200, shelfLife: '30 days from manufacture', ingredients: ['Ghee', 'Gram flour', 'Sugar'], nutrition: [560, 5, 50, 40, 38, 24, 10], desc: 'Rich, ghee-laden Mysore pak.' },
            { name: 'Milk Cake', hsn: '2106', gst: 5, packs: [g(250)], price: 180, shelfLife: '15 days from manufacture', ingredients: ['Milk', 'Sugar', 'Ghee'], nutrition: [380, 9, 50, 45, 16, 10, 80], desc: 'Grainy, caramelised milk cake.' },
            { name: 'Toffees', hsn: '1704', gst: 5, packs: [g(250)], price: 80, shelfLife: MONTHS(12), ingredients: ['Sugar', 'Liquid glucose', 'Milk solids', 'Butter', '%F'], nutrition: [430, 2, 80, 60, 11, 7, 150], desc: 'Chewy, individually wrapped toffees.', flavours: ['Coffee', 'Mango', 'Caramel', 'Chocolate'] },
            { name: 'Hard Boiled Candies', hsn: '1704', gst: 5, packs: [g(200)], price: 60, shelfLife: MONTHS(12), ingredients: ['Sugar', 'Liquid glucose', '%F', 'Salt', 'Spices'], nutrition: [390, 0, 97, 70, 0, 0, 300], desc: 'Tangy, nostalgic candies.', flavours: ['Tamarind', 'Raw Mango', 'Orange', 'Kala Khatta'] },
            { name: 'Agra Petha', hsn: '2006', gst: 5, packs: [g(500)], price: 120, shelfLife: '30 days from manufacture', ingredients: ['Ash gourd', 'Sugar'], nutrition: [300, 0.3, 75, 72, 0.1, 0, 10], desc: 'Translucent candied ash gourd.' }
        ]
    }
];

/** Fictional brands: prefix × suffix (16 × 8 = 128). Each has its own price level. */
const BRAND_PREFIXES = ['Mitti', 'Saffron', 'Daily', 'Nanima\'s', 'Hill', 'Pure', 'Golden', 'Village', 'Monsoon', 'Tamarind', 'Kesar', 'Peepal', 'Banyan', 'Sunrise', 'Lotus', 'Ganga'];
const BRAND_SUFFIXES = ['Pantry', 'Table', 'Basket', 'Kitchen', 'Orchard', 'Harvest', 'Farms', 'Foods'];
const TAGLINES = [
    'Packed fresh in small batches.',
    'No artificial colours or flavours.',
    'Sourced directly from farmer groups.',
    'Quality checked at every step.',
    'A family favourite since 1998.',
    'Sealed for freshness.',
    'Carefully cleaned and sorted.',
    'Store in a cool, dry place.'
];

/** mulberry32: small, fast, seedable. */
export const makeRng = (seed: number) => {
    let a = seed >>> 0;
    return (): number => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const round1 = (n: number): number => Math.round(n * 10) / 10;

/** EAN-13 in the "2" range (restricted to in-store use), so it can never be a real product's barcode. */
const ean13 = (seq: number): string => {
    const body = `2${String(seq).padStart(11, '0')}`;
    const sum = [...body].reduce((s, d, i) => s + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
    return body + ((10 - (sum % 10)) % 10);
};

/** Price of a pack relative to the first: bigger packs are cheaper per gram. */
const packPrice = (base: number, first: Pack, pack: Pack): number => {
    const toBase = (p: Pack) => (p[1] === 'kg' || p[1] === 'l' ? p[0] * 1000 : p[0]);
    const ratio = toBase(pack) / toBase(first);
    return base * Math.pow(ratio, 0.92);
};

/** Shop-style rounding: under 100 to the rupee, above it to x9 (e.g. 249). */
const shopPrice = (n: number): number => (n < 100 ? Math.max(5, Math.round(n)) : Math.max(99, Math.round(n / 10) * 10 - 1));

export interface DummyCatalogOptions {
    /** Number of products. */
    count: number;
    /** Same seed, same catalogue. */
    seed?: number;
}

export interface DummyCatalog {
    header: string[];
    /** One array of rows per product, in CSV column order. */
    products: string[][][];
    /** Products that could be generated with these brands and items. */
    poolSize: number;
}

const HEADER = CSV_COLUMNS.map((c) => c.key).filter((k) => k !== 'productId' && k !== 'version');

/** Every (item, flavour, brand) combination, as indexes, in a fixed order. */
const pool = (): { cat: number; item: number; flavour: string | null; brand: string }[] => {
    const brands = BRAND_PREFIXES.flatMap((p) => BRAND_SUFFIXES.map((s) => `${p} ${s}`));
    const out: { cat: number; item: number; flavour: string | null; brand: string }[] = [];
    DUMMY_CATEGORIES.forEach((c, ci) => c.items.forEach((it, ii) => {
        for (const flavour of it.flavours ?? [null]) for (const brand of brands) out.push({ cat: ci, item: ii, flavour, brand });
    }));
    return out;
};

export const generateDummyCatalog = ({ count, seed = 42 }: DummyCatalogOptions): DummyCatalog => {
    const all = pool();
    if (!Number.isInteger(count) || count < 1 || count > all.length) {
        throw new Error(`count must be between 1 and ${all.length}`);
    }
    const rand = makeRng(seed);
    const between = (lo: number, hi: number) => lo + rand() * (hi - lo);
    const chance = (p: number) => rand() < p;

    // Partial Fisher-Yates: a random sample of `count` combinations
    for (let i = 0; i < count; i++) {
        const j = i + Math.floor(rand() * (all.length - i));
        [all[i], all[j]] = [all[j], all[i]];
    }
    const picked = all.slice(0, count).sort((a, b) => a.cat - b.cat || a.item - b.item || a.brand.localeCompare(b.brand) || String(a.flavour).localeCompare(String(b.flavour)));

    // Brand price levels are fixed per brand (not per product), so a brand is consistently cheap or premium
    const levelOf = (brand: string) => {
        let h = seed >>> 0;
        for (const ch of brand) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
        return 0.8 + makeRng(h)() * 0.55;
    };

    const col = new Map(HEADER.map((k, i) => [k, i]));
    let barcodeSeq = (seed % 1000) * 1e6;
    const products: string[][][] = picked.map((p, n) => {
        const category = DUMMY_CATEGORIES[p.cat];
        const item = category.items[p.item];
        const name = `${p.brand} ${p.flavour ? `${p.flavour} ` : ''}${item.name}`;
        const handle = slug(name);
        const level = levelOf(p.brand);

        // Always the smallest pack, then each larger one with a 60% chance
        const packs = [item.packs[0], ...item.packs.slice(1).filter(() => chance(0.6))];
        const ingredients = item.ingredients.map((i) => i.replace('%F', p.flavour ?? '')).map((i) => i.trim()).filter(Boolean);
        const jitter = () => 1 + (rand() - 0.5) * 0.16;
        const [kcal, protein, carbs, sugar, fat, sat, sodium] = item.nutrition.map((v) => v * jitter());
        const nutrition = {
            energyKcal: Math.round(kcal),
            protein: round1(protein),
            carbohydrates: round1(carbs),
            sugar: round1(Math.min(sugar, carbs)),
            fat: round1(fat),
            saturatedFat: round1(Math.min(sat, fat)),
            sodium: Math.round(sodium)
        };
        // Some brands sell at MRP, others discount; a few products run a deep discount
        const discountRate = chance(0.35) ? 0 : chance(0.1) ? between(0.2, 0.35) : between(0.03, 0.18);
        const outOfStock = chance(0.05);

        return packs.map((pack, v) => {
            const row = new Array<string>(HEADER.length).fill('');
            const set = (key: string, value: string | number | boolean) => { row[col.get(key)!] = String(value); };
            if (v === 0) {
                set('name', name);
                set('category', category.name);
                set('description', `${item.desc} ${TAGLINES[Math.floor(rand() * TAGLINES.length)]}`);
                set('bestseller', chance(0.08));
                set('weight', pack[0]);
                set('weightUnit', pack[1]);
                set('shelfLife', item.shelfLife);
                set('ingredients', ingredients.join(LIST_SEPARATOR));
                if (item.benefits) set('benefits', item.benefits.join(LIST_SEPARATOR));
            }
            const price = shopPrice(packPrice(item.price, item.packs[0], pack) * level * between(0.95, 1.05));
            const mrp = discountRate === 0 ? price : Math.ceil(price / (1 - discountRate) / 5) * 5;
            const size = packLabel(String(pack[0]), pack[1]);
            // Stock is skewed: most variants hold a few dozen, some hundreds
            const stock = outOfStock || chance(0.03) ? 0 : Math.round(Math.exp(between(Math.log(3), Math.log(800))));
            const status = v === 0 ? 'active' : chance(0.03) ? 'hidden' : chance(0.02) ? 'draft' : 'active';

            set('handle', handle);
            set('option1Name', DEFAULT_OPTION_NAME);
            set('option1Value', size);
            set('sku', `DMY-${category.code}-${String(n + 1).padStart(5, '0')}-${size.replace(/\s+/g, '').toUpperCase()}`);
            set('barcode', ean13(++barcodeSeq));
            set('sellingPrice', price);
            set('mrp', mrp);
            set('costPrice', Math.round(price * between(0.6, 0.82)));
            set('gstRate', item.gst);
            set('hsnCode', item.hsn);
            set('stock', stock);
            set('netWeight', pack[0]);
            set('netWeightUnit', pack[1]);
            if (v === 0) set('isDefault', true);
            set('status', status);
            for (const [k, val] of Object.entries(nutrition)) set(k, val);
            return row;
        });
    });

    return { header: HEADER, products, poolSize: all.length };
};

/**
 * Split into CSV files of at most `maxRows` data rows, never splitting a product across files
 * (the import groups rows into products per file).
 */
export const toCsvParts = (catalog: DummyCatalog, maxRows = MAX_IMPORT_ROWS): { csv: string; products: number; rows: number }[] => {
    const parts: { rows: string[][]; products: number }[] = [];
    let current: { rows: string[][]; products: number } = { rows: [], products: 0 };
    for (const productRows of catalog.products) {
        if (current.rows.length > 0 && current.rows.length + productRows.length > maxRows) {
            parts.push(current);
            current = { rows: [], products: 0 };
        }
        current.rows.push(...productRows);
        current.products++;
    }
    if (current.rows.length > 0) parts.push(current);
    return parts.map((p) => ({ csv: toCsv([catalog.header, ...p.rows]), products: p.products, rows: p.rows.length }));
};

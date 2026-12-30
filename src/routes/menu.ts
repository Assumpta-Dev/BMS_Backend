import { Router } from 'express';
import { q, tx, audit } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER', 'KITCHEN', 'SALES', 'RECEPTION'));

const DEPARTMENTS = ['BAR', 'KITCHEN'] as const;

/** List menu items — optional ?department=BAR|KITCHEN */
r.get('/', h(async (req, res) => {
  const { department } = req.query as Record<string, string>;
  // Self-heal: remove duplicates on every fetch
  await q(`
    delete from menu_items where id in (
      select id from (
        select id, row_number() over (
          partition by business_id, lower(name), department
          order by created_at asc
        ) as rn
        from menu_items where business_id=$1
      ) t where rn > 1
    )`, [req.user!.businessId]);
  const { rows } = await q(
    `select id, name, category, department, price::float, available
     from menu_items where business_id=$1
     ${department ? 'and department=$2' : ''}
     order by department, category, name`,
    department ? [req.user!.businessId, department] : [req.user!.businessId]);
  res.json(rows);
}));

r.post('/', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { name, category, department, price } = req.body || {};
  if (!name?.trim()) throw err(400, 'Name is required');
  if (typeof department !== 'string' || !DEPARTMENTS.includes(department as typeof DEPARTMENTS[number])) {
    throw err(400, 'department must be BAR or KITCHEN');
  }
  const itemDepartment = department as typeof DEPARTMENTS[number];
  const { rows } = await q(
    `insert into menu_items(business_id, name, category, department, price)
     values($1,$2,$3,$4,$5) returning id`,
    [u.businessId, name.trim(), category || 'General', itemDepartment, Number(price) || 0]);
  res.status(201).json({ id: rows[0].id });
}));

r.patch('/:id', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { name, category, price, available } = req.body || {};
  if (available !== undefined && typeof available !== 'boolean') {
    throw err(400, 'available must be a boolean');
  }
  const { rowCount } = await q(
    `update menu_items set
       name=coalesce($1,name), category=coalesce($2,category),
       price=coalesce($3,price),
       available=coalesce($4,available)
     where id=$5 and business_id=$6`,
    [name || null, category || null,
     price !== undefined ? Number(price) : null,
     available !== undefined ? available : null,
     req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Menu item not found');
  res.json({ ok: true });
}));

r.delete('/:id', allow('MANAGER'), h(async (req, res) => {
  await q('delete from menu_items where id=$1 and business_id=$2',
    [req.params.id, req.user!.businessId]);
  res.json({ ok: true });
}));

// ── SEED: load the full hotel menu ──────────────────────────────────────────
// Bar drinks are also seeded into inventory (department=BAR).
// Safe to call multiple times — skips items that already exist by name+department.

const BAR_ITEMS: { name: string; category: string; price: number; bottlePrice?: number }[] = [
  // SCOTCH WHISKY
  { name: 'Glenfiddich 12 years', category: 'Scotch Whisky', price: 10000, bottlePrice: 180000 },
  { name: 'Glenfiddich 15 years', category: 'Scotch Whisky', price: 12000, bottlePrice: 200000 },
  { name: 'Glenfiddich 18 years', category: 'Scotch Whisky', price: 15000, bottlePrice: 250000 },
  { name: 'DoubleBlack', category: 'Scotch Whisky', price: 10000, bottlePrice: 170000 },
  { name: 'Black Barrel', category: 'Scotch Whisky', price: 8000, bottlePrice: 140000 },
  // GIN
  { name: "Gordon's Gin", category: 'Gin', price: 5000, bottlePrice: 60000 },
  { name: 'Beefeater', category: 'Gin', price: 5000, bottlePrice: 60000 },
  { name: 'Bombay', category: 'Gin', price: 8000, bottlePrice: 100000 },
  { name: 'Hendricks', category: 'Gin', price: 10000, bottlePrice: 140000 },
  // TEQUILA
  { name: 'Tequila Camino', category: 'Tequila', price: 6000, bottlePrice: 80000 },
  { name: 'Tequila Olmeca Gold', category: 'Tequila', price: 6000, bottlePrice: 80000 },
  { name: 'Tequila Olmeca Dark Chocolate', category: 'Tequila', price: 6000, bottlePrice: 80000 },
  // WHISKY
  { name: 'Black Label', category: 'Whisky', price: 6000, bottlePrice: 140000 },
  { name: 'Jameson', category: 'Whisky', price: 6000, bottlePrice: 100000 },
  { name: 'Jack Daniel', category: 'Whisky', price: 8000, bottlePrice: 140000 },
  { name: 'Jack Daniel Honey', category: 'Whisky', price: 8000, bottlePrice: 140000 },
  { name: 'Jack Daniel Gentleman', category: 'Whisky', price: 8000, bottlePrice: 140000 },
  // WINES
  { name: 'Spier Signature Chardonnay', category: 'White Wine', price: 35000 },
  { name: 'Grandsud Chardonnay', category: 'White Wine', price: 45000 },
  { name: 'Domaine de Bergeon', category: 'White Wine', price: 8000, bottlePrice: 35000 },
  { name: 'Grandsud Sauvignon Blanc', category: 'White Wine', price: 45000 },
  { name: 'Nederburg', category: 'White Wine', price: 40000 },
  { name: "Barond'Arignac White", category: 'White Wine', price: 35000 },
  { name: 'Grand Verdus White Small', category: 'White Wine', price: 40000 },
  { name: 'Pinta Negra White', category: 'White Wine', price: 35000 },
  { name: "Baron d'Arignac Red", category: 'Red Wine', price: 8000, bottlePrice: 30000 },
  { name: 'Grand Verdus Rose Small', category: 'Red Wine', price: 45000 },
  // BEERS
  { name: 'Heineken', category: 'Beer', price: 2500 },
  { name: 'Mutzig', category: 'Beer', price: 2000 },
  { name: 'Amstel', category: 'Beer', price: 2000 },
  { name: 'Tusker Malt', category: 'Beer', price: 3000 },
  { name: 'Skol Malt', category: 'Beer', price: 2000 },
  { name: 'Virunga', category: 'Beer', price: 2000 },
  { name: 'Guinness', category: 'Beer', price: 3000 },
  { name: 'Legend', category: 'Beer', price: 2400 },
  { name: 'Bavaria Alc', category: 'Beer', price: 4000 },
  { name: 'Brok Bottle', category: 'Beer', price: 4000 },
  { name: 'Bacardi Lemonade', category: 'Beer', price: 4000 },
  { name: 'Savana', category: 'Beer', price: 5000 },
  { name: 'Leffe Blonde/Brune', category: 'Beer', price: 5000 },
  { name: 'Smirnoff Guarana', category: 'Beer', price: 4000 },
  { name: 'Smirnoff Ice Black', category: 'Beer', price: 3500 },
  // LIQUORS & SPIRITS
  { name: 'Amarula', category: 'Liquors & Spirits', price: 15000, bottlePrice: 75000 },
  { name: 'Martini', category: 'Liquors & Spirits', price: 10000, bottlePrice: 60000 },
  { name: "Sherdan's", category: 'Liquors & Spirits', price: 25000, bottlePrice: 120000 },
  { name: 'Baileys', category: 'Liquors & Spirits', price: 20000, bottlePrice: 100000 },
  { name: 'Cointreau', category: 'Liquors & Spirits', price: 8000, bottlePrice: 100000 },
  { name: 'Grand Marnier', category: 'Liquors & Spirits', price: 20000, bottlePrice: 100000 },
  // SOFT DRINKS
  { name: 'Fanta (orange/fiesta/citron)', category: 'Soft Drinks', price: 1000 },
  { name: 'Coca Cola / Sprite / Coca Zero', category: 'Soft Drinks', price: 1000 },
  { name: 'Water', category: 'Soft Drinks', price: 1000 },
  { name: 'Panache', category: 'Soft Drinks', price: 1500 },
  { name: 'Juice Inyanga (Mango/Apple)', category: 'Soft Drinks', price: 1500 },
  // ENERGY DRINKS
  { name: 'Redbull', category: 'Energy Drinks', price: 5000 },
  { name: 'Bavaria Without Alcohol', category: 'Energy Drinks', price: 5000 },
  // FRESH JUICE
  { name: 'Fresh Juice Pineapple', category: 'Fresh Juice', price: 4000 },
  { name: 'Fresh Juice Watermelon', category: 'Fresh Juice', price: 4000 },
  { name: 'Fresh Juice Passion', category: 'Fresh Juice', price: 5000 },
  { name: 'Fresh Juice Mango', category: 'Fresh Juice', price: 5000 },
  { name: 'Fresh Juice Orange', category: 'Fresh Juice', price: 5000 },
  { name: 'Fresh Tree Tomato Juice', category: 'Fresh Juice', price: 5000 },
  { name: 'Fresh Cocktail Juice', category: 'Fresh Juice', price: 4000 },
  // SMOOTHIES
  { name: 'Mango Smoothie', category: 'Smoothies', price: 5000 },
  { name: 'Banana Smoothie', category: 'Smoothies', price: 4500 },
  { name: 'Tropical Smoothie', category: 'Smoothies', price: 6000 },
  // MILKSHAKE
  { name: 'Vanilla Milkshake', category: 'Milkshake', price: 3000 },
  { name: 'Banana Milkshake', category: 'Milkshake', price: 3000 },
  { name: 'Mango Milkshake', category: 'Milkshake', price: 4000 },
  // KIDS DRINKS
  { name: 'Kids Fresh Juice', category: 'Kids Menu', price: 2000 },
  { name: 'Kids Milkshake', category: 'Kids Menu', price: 2000 },
  { name: 'Kids Yogurt', category: 'Kids Menu', price: 2000 },
  { name: 'Kids Smoothie', category: 'Kids Menu', price: 2000 },
];

const KITCHEN_ITEMS: { name: string; category: string; price: number }[] = [
  // BREAKFAST
  { name: 'Simple Breakfast', category: 'Breakfast', price: 8000 },
  { name: 'Full Breakfast', category: 'Breakfast', price: 13000 },
  // EGGS DISH
  { name: 'Boiled Eggs (2 pcs)', category: 'Eggs Dish', price: 1500 },
  { name: 'Plain Omelet (2 eggs)', category: 'Eggs Dish', price: 1500 },
  { name: 'Cheese Omelet', category: 'Eggs Dish', price: 3000 },
  { name: 'Spanish Omelet', category: 'Eggs Dish', price: 5000 },
  { name: 'Special Omelet', category: 'Eggs Dish', price: 5000 },
  { name: 'Sun Side Up Omelet 2pcs', category: 'Eggs Dish', price: 2000 },
  { name: 'Scrambled Eggs', category: 'Eggs Dish', price: 3000 },
  { name: 'Ham and Cheese Omelet', category: 'Eggs Dish', price: 4000 },
  { name: 'Ham Omelet', category: 'Eggs Dish', price: 3000 },
  // HOT BEVERAGES
  { name: 'Rwanda Tea', category: 'Hot Beverages', price: 3000 },
  { name: 'African Tea', category: 'Hot Beverages', price: 4000 },
  { name: 'Ginger Tea', category: 'Hot Beverages', price: 4000 },
  { name: 'Hot Milk', category: 'Hot Beverages', price: 4000 },
  { name: 'Hot Chocolate', category: 'Hot Beverages', price: 4000 },
  { name: 'Spice Tea', category: 'Hot Beverages', price: 5000 },
  { name: 'American Coffee', category: 'Hot Beverages', price: 5000 },
  // COLD STARTERS
  { name: 'Fresh Garden Mixed Salad', category: 'Cold Starters', price: 5000 },
  { name: "Chef's Salad", category: 'Cold Starters', price: 6000 },
  { name: 'Avocado Salad with Tuna', category: 'Cold Starters', price: 6000 },
  { name: 'Kacumbari Salad', category: 'Cold Starters', price: 6000 },
  // HOT STARTERS
  { name: 'Cream of Mushroom Soup', category: 'Hot Starters', price: 5000 },
  { name: 'Cream of Tomato Soup', category: 'Hot Starters', price: 5000 },
  { name: 'Cream of Fresh Vegetable Soup', category: 'Hot Starters', price: 5000 },
  { name: 'Chicken Vegetable Soup', category: 'Hot Starters', price: 6000 },
  // CHICKEN
  { name: 'Chicken Breast with Sauce', category: 'Chicken', price: 8000 },
  { name: '1/4 Roasted Chicken', category: 'Chicken', price: 8000 },
  { name: 'Fried Boneless Chicken Breast', category: 'Chicken', price: 10000 },
  { name: 'Fried Sliced Chicken in Vegetables', category: 'Chicken', price: 10000 },
  { name: '1/2 Chicken Stew with Cassava', category: 'Chicken', price: 15000 },
  { name: 'Boiled 1/4 Chicken', category: 'Chicken', price: 8000 },
  { name: 'Chicken Strogonoff', category: 'Chicken', price: 10000 },
  { name: 'Chicken Nuggets', category: 'Chicken', price: 10000 },
  { name: 'Whole Chicken with Pilau Rice', category: 'Chicken', price: 25000 },
  // FISH
  { name: 'Grilled/Fried Fish Fillet with Lemon Butter', category: 'Fish', price: 10000 },
  { name: 'Coated Fish Fillet with Tartar Sauce', category: 'Fish', price: 12000 },
  { name: 'Tilapia Fish Fillet', category: 'Fish', price: 12000 },
  { name: 'Capitain Fish Fillet', category: 'Fish', price: 12000 },
  { name: 'Whole Fish with Potatoes and Veg', category: 'Fish', price: 20000 },
  { name: 'Whole Fish with Chips and Salads', category: 'Fish', price: 20000 },
  { name: 'Whole Fish with Cassava and Vegetables', category: 'Fish', price: 25000 },
  { name: 'Whole Fish Tilapia with Chips 500gr', category: 'Fish', price: 8000 },
  // PORK
  { name: '1/2 kg Shallow Fried Akabenz', category: 'Pork', price: 8000 },
  { name: '1kg Shallow Fried Akabenzi', category: 'Pork', price: 15000 },
  { name: 'Grilled Pork Chops', category: 'Pork', price: 15000 },
  // BEEF
  { name: 'Beef Escalope', category: 'Beef', price: 10000 },
  { name: 'Classic Filet Steak', category: 'Beef', price: 10000 },
  { name: 'Green Pepper Steak', category: 'Beef', price: 10000 },
  { name: 'Beef Curry Stew', category: 'Beef', price: 10000 },
  // PASTA
  { name: 'Spaghetti Bolognese', category: 'Pasta', price: 8000 },
  { name: 'Spaghetti Napolitana', category: 'Pasta', price: 8000 },
  { name: 'Macaroni Carbonara', category: 'Pasta', price: 10000 },
  { name: 'Spaghetti Garlic', category: 'Pasta', price: 10000 },
  { name: 'Spaghetti Spicy Meat Ball', category: 'Pasta', price: 10000 },
  { name: 'Lasagne', category: 'Pasta', price: 10000 },
  // WRAPS
  { name: 'Chicken Mushroom Tortilla Wraps', category: 'Wraps', price: 12000 },
  { name: 'Fresh Garden Chapatti Wraps', category: 'Wraps', price: 10000 },
  { name: 'Chapatti Omelet Wraps', category: 'Wraps', price: 10000 },
  { name: 'Grilled Vegetable Wraps', category: 'Wraps', price: 10000 },
  { name: 'Roll Eggs', category: 'Wraps', price: 10000 },
  // SNACKS
  { name: 'River', category: 'Snacks', price: 6000 },
  { name: 'Beef Burger', category: 'Snacks', price: 8000 },
  { name: 'Cheese Burger', category: 'Snacks', price: 8000 },
  { name: 'Gozette', category: 'Snacks', price: 5000 },
  { name: 'Croque Madame', category: 'Snacks', price: 10000 },
  { name: 'Croque Monsieur', category: 'Snacks', price: 10000 },
  { name: 'Club Sandwich', category: 'Snacks', price: 10000 },
  { name: 'Chicken Wings with French Fries', category: 'Snacks', price: 7000 },
  { name: 'Fish Finger with French Fries', category: 'Snacks', price: 7000 },
  { name: 'Meat Ball Grilled', category: 'Snacks', price: 6000 },
  { name: 'Chicken Burger', category: 'Snacks', price: 8000 },
  { name: 'Plain Chicken Wings', category: 'Snacks', price: 8000 },
  { name: 'Plain Fish Finger', category: 'Snacks', price: 5000 },
  { name: 'Plain Meatball', category: 'Snacks', price: 5000 },
  // VEGETARIAN
  { name: 'Mixed Vegetables with Mushroom Curry', category: 'Vegetarian', price: 10000 },
  { name: 'Banana/Potatoes Agatogo with Peas', category: 'Vegetarian', price: 5000 },
  // GRILLING / BARBECUE
  { name: 'Fish with Chips and Salade', category: 'Grilling & BBQ', price: 20000 },
  { name: 'Whole Fish with Potato Wages and Vegetables', category: 'Grilling & BBQ', price: 25000 },
  { name: 'Whole Grilled Chicken with French Fries', category: 'Grilling & BBQ', price: 20000 },
  { name: 'Fish Brochette with French Fries', category: 'Grilling & BBQ', price: 5000 },
  { name: 'Beef Brochette with French Fries', category: 'Grilling & BBQ', price: 5000 },
  { name: 'Goat Brochette with French Fries', category: 'Grilling & BBQ', price: 5000 },
  { name: 'Fish/Chicken Brochette Plain', category: 'Grilling & BBQ', price: 3000 },
  { name: 'Goat Brochette Plain', category: 'Grilling & BBQ', price: 2500 },
  { name: 'Beef Brochette Plain', category: 'Grilling & BBQ', price: 3000 },
  { name: 'Zingalo Brochette', category: 'Grilling & BBQ', price: 3000 },
  { name: 'Grilled Potatoes Plate', category: 'Grilling & BBQ', price: 3000 },
  { name: 'Full Goat with Rice', category: 'Grilling & BBQ', price: 180000 },
  { name: 'Full Chicken with Rice', category: 'Grilling & BBQ', price: 25000 },
  { name: 'Nyamachoma with French Fries', category: 'Grilling & BBQ', price: 30000 },  // BUFFET
  { name: 'Buffet (1 meat)', category: 'Buffet', price: 10000 },
  { name: 'Buffet (2 meats)', category: 'Buffet', price: 13000 },
  { name: 'Buffet (3 meats: beef, chicken, fish)', category: 'Buffet', price: 15000 },
  // KIDS FOOD
  { name: 'Kids Cheese & Ham Sandwich', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Club Sandwich', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Croque Monsieur', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Chicken Sandwich', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Chicken Wings', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Fish Fingers', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Plain Chips', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Mini Brochette', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Samosa', category: 'Kids Menu', price: 2000 },
  { name: 'Kids Meat Ball', category: 'Kids Menu', price: 2000 },
  { name: 'Kids Spaghetti Bolognaise', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Mini Burgers', category: 'Kids Menu', price: 3000 },
  { name: 'Kids Mini Pizza', category: 'Kids Menu', price: 5000 },
  { name: 'Kids Ice Cream', category: 'Kids Menu', price: 2000 },
  { name: 'Kids Mabo Cake', category: 'Kids Menu', price: 2000 },
  { name: 'Kids Pan Cake', category: 'Kids Menu', price: 2000 },
];

r.post('/seed', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  let menuAdded = 0;
  let invAdded = 0;

  await tx(async (c) => {
    // Remove duplicates first: keep the oldest row per (business_id, name, department)
    await c.query(`
      delete from menu_items where id in (
        select id from (
          select id, row_number() over (
            partition by business_id, lower(name), department
            order by created_at asc
          ) as rn
          from menu_items where business_id=$1
        ) t where rn > 1
      )`, [u.businessId]);

    await c.query(`
      delete from inventory where id in (
        select id from (
          select id, row_number() over (
            partition by business_id, lower(name), department
            order by created_at asc
          ) as rn
          from inventory where business_id=$1 and department='BAR'
        ) t where rn > 1
      )`, [u.businessId]);
    // Seed bar menu items + bar inventory
    for (const item of BAR_ITEMS) {
      // Menu item
      const exists = (await c.query(
        `select 1 from menu_items where business_id=$1 and name=$2 and department='BAR'`,
        [u.businessId, item.name])).rowCount;
      if (!exists) {
        await c.query(
          `insert into menu_items(business_id, name, category, department, price)
           values($1,$2,$3,'BAR',$4)`,
          [u.businessId, item.name, item.category, item.price]);
        menuAdded++;
      }
      // Inventory item (use bottle price if available, else serving price)
      const invPrice = item.bottlePrice ?? item.price;
      const invExists = (await c.query(
        `select 1 from inventory where business_id=$1 and name=$2 and department='BAR'`,
        [u.businessId, item.name])).rowCount;
      if (!invExists) {
        await c.query(
          `insert into inventory(business_id, name, category, department, unit_price, stocked, min_stock_level)
           values($1,$2,$3,'BAR',$4,0,2)`,
          [u.businessId, item.name, item.category, invPrice]);
        invAdded++;
      }
    }

    // Seed kitchen menu items only (no inventory)
    for (const item of KITCHEN_ITEMS) {
      const exists = (await c.query(
        `select 1 from menu_items where business_id=$1 and name=$2 and department='KITCHEN'`,
        [u.businessId, item.name])).rowCount;
      if (!exists) {
        await c.query(
          `insert into menu_items(business_id, name, category, department, price)
           values($1,$2,$3,'KITCHEN',$4)`,
          [u.businessId, item.name, item.category, item.price]);
        menuAdded++;
      }
    }

    await audit({ query: c.query.bind(c) }, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'SEED_MENU', entity: 'menu_items', detail: { menuAdded, invAdded } });
  });

  res.json({ ok: true, menuAdded, invAdded });
}));

export default r;

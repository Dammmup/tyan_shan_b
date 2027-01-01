import mongoose from 'mongoose';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import {
  Permission,
  ProductionCenter,
  TableStatus,
  UserStatus,
} from './common/enums';
import { ROLE_PERMISSIONS } from './common/role-permissions';
import { hasFlag, runScript } from './common/utils/script';
import { OrganizationSchema } from './modules/organizations/organization.schema';
import { RestaurantSchema } from './modules/restaurants/restaurant.schema';
import { RoleSchema } from './modules/roles/role.schema';
import { UserSchema } from './modules/users/user.schema';
import { HallSchema, TableSchema } from './modules/halls/hall-table.schema';
import { CategorySchema, ProductSchema } from './modules/menu/menu.schemas';
import {
  PrinterSchema,
  PrinterAgentTokenSchema,
} from './modules/printers/printer.schemas';

const ROLE_PERMS: Record<string, Permission[]> = ROLE_PERMISSIONS;

/**
 * Demo cafe for development. It starts by emptying the database, so it refuses
 * to touch one that already holds a cafe unless told to with `--wipe`.
 */
async function seed() {
  const Organization = mongoose.model('Organization', OrganizationSchema);
  const Restaurant = mongoose.model('Restaurant', RestaurantSchema);
  const Role = mongoose.model('Role', RoleSchema);
  const User = mongoose.model('User', UserSchema);
  const Hall = mongoose.model('Hall', HallSchema);
  const Table = mongoose.model('Table', TableSchema);
  const Category = mongoose.model('Category', CategorySchema);
  const Product = mongoose.model('Product', ProductSchema);
  const Printer = mongoose.model('Printer', PrinterSchema);
  const AgentToken = mongoose.model(
    'PrinterAgentToken',
    PrinterAgentTokenSchema,
  );

  if ((await Organization.countDocuments({})) && !hasFlag('wipe')) {
    throw new Error(
      'В базе уже есть кафе, демо-данные его сотрут. Если это тестовая база, запустите с флагом --wipe.',
    );
  }

  await Promise.all([
    Organization.deleteMany({}),
    Restaurant.deleteMany({}),
    Role.deleteMany({}),
    User.deleteMany({}),
    Hall.deleteMany({}),
    Table.deleteMany({}),
    Category.deleteMany({}),
    Product.deleteMany({}),
    Printer.deleteMany({}),
    AgentToken.deleteMany({}),
  ]);

  const org = await Organization.create({
    name: 'Tyan Shan Demo',
    isActive: true,
  });
  const restaurant = await Restaurant.create({
    name: 'Главный',
    organizationId: org._id,
    isActive: true,
    timezone: 'Asia/Almaty',
  });

  const roleDocs: Record<string, mongoose.Document> = {};
  for (const [name, permissions] of Object.entries(ROLE_PERMS)) {
    roleDocs[name] = await Role.create({
      name,
      permissions,
      organizationId: org._id,
      isSystem: true,
    });
  }

  const passwordHash = await bcrypt.hash('password123', 10);
  await User.create({
    email: 'owner@demo.kz',
    name: 'Owner Demo',
    passwordHash,
    roleId: roleDocs.OWNER._id,
    organizationId: org._id,
    restaurantId: restaurant._id,
    status: UserStatus.ACTIVE,
    refreshTokens: [],
  });

  await User.create({
    email: 'waiter@demo.kz',
    name: 'Waiter Demo',
    passwordHash,
    pinHash: await bcrypt.hash('1111', 10),
    roleId: roleDocs.WAITER._id,
    organizationId: org._id,
    restaurantId: restaurant._id,
    status: UserStatus.ACTIVE,
    refreshTokens: [],
  });

  await User.create({
    email: 'senior@demo.kz',
    name: 'Senior Waiter',
    passwordHash,
    pinHash: await bcrypt.hash('4444', 10),
    roleId: roleDocs.SENIOR_WAITER._id,
    organizationId: org._id,
    restaurantId: restaurant._id,
    status: UserStatus.ACTIVE,
    refreshTokens: [],
  });

  await User.create({
    email: 'cashier@demo.kz',
    name: 'Cashier Demo',
    passwordHash,
    pinHash: await bcrypt.hash('2222', 10),
    roleId: roleDocs.CASHIER._id,
    organizationId: org._id,
    restaurantId: restaurant._id,
    status: UserStatus.ACTIVE,
    refreshTokens: [],
  });

  await User.create({
    email: 'kitchen@demo.kz',
    name: 'Kitchen Demo',
    passwordHash,
    pinHash: await bcrypt.hash('3333', 10),
    roleId: roleDocs.KITCHEN._id,
    organizationId: org._id,
    restaurantId: restaurant._id,
    status: UserStatus.ACTIVE,
    refreshTokens: [],
  });

  const hall = await Hall.create({
    name: 'Основной зал',
    organizationId: org._id,
    restaurantId: restaurant._id,
    isActive: true,
    sortOrder: 1,
  });

  const tables = [];
  for (let i = 1; i <= 9; i++) {
    const col = (i - 1) % 3;
    const row = Math.floor((i - 1) / 3);
    tables.push({
      name: `T${i}`,
      hallId: hall._id,
      organizationId: org._id,
      restaurantId: restaurant._id,
      positionX: 40 + col * 120,
      positionY: 40 + row * 120,
      width: 80,
      height: 80,
      status: TableStatus.FREE,
      seats: 4,
      isActive: true,
    });
  }
  await Table.insertMany(tables);

  const cats = {
    hot: await Category.create({
      name: 'Горячее',
      organizationId: org._id,
      restaurantId: restaurant._id,
      sortOrder: 1,
      isActive: true,
    }),
    drinks: await Category.create({
      name: 'Напитки',
      organizationId: org._id,
      restaurantId: restaurant._id,
      sortOrder: 2,
      isActive: true,
    }),
    dessert: await Category.create({
      name: 'Десерты',
      organizationId: org._id,
      restaurantId: restaurant._id,
      sortOrder: 3,
      isActive: true,
    }),
  };

  // Prices in tiyns (1 tenge = 100 tiyns)
  await Product.insertMany([
    {
      name: 'Лагман',
      categoryId: cats.hot._id,
      organizationId: org._id,
      restaurantId: restaurant._id,
      basePriceTiyns: 2500 * 100,
      productionCenter: ProductionCenter.KITCHEN,
      isActive: true,
    },
    {
      name: 'Стейк',
      categoryId: cats.hot._id,
      organizationId: org._id,
      restaurantId: restaurant._id,
      basePriceTiyns: 8000 * 100,
      productionCenter: ProductionCenter.GRILL,
      isActive: true,
    },
    {
      name: 'Кола',
      categoryId: cats.drinks._id,
      organizationId: org._id,
      restaurantId: restaurant._id,
      basePriceTiyns: 700 * 100,
      productionCenter: ProductionCenter.BAR,
      isActive: true,
    },
    {
      name: 'Кофе',
      categoryId: cats.drinks._id,
      organizationId: org._id,
      restaurantId: restaurant._id,
      basePriceTiyns: 900 * 100,
      productionCenter: ProductionCenter.BAR,
      isActive: true,
    },
    {
      name: 'Чизкейк',
      categoryId: cats.dessert._id,
      organizationId: org._id,
      restaurantId: restaurant._id,
      basePriceTiyns: 3000 * 100,
      productionCenter: ProductionCenter.DESSERT,
      isActive: true,
    },
  ]);

  await Printer.create({
    name: 'Термопринтер',
    organizationId: org._id,
    restaurantId: restaurant._id,
    productionCenter: ProductionCenter.OTHER,
    ip: '192.168.1.50',
    port: 9100,
    isActive: true,
  });
  const agentToken = randomBytes(32).toString('hex');
  await AgentToken.create({
    organizationId: org._id,
    restaurantId: restaurant._id,
    token: agentToken,
    deviceName: 'demo-printer-agent',
    isActive: true,
  });

  console.log('Демо-данные созданы:', org.name);
  console.log('Владелец: owner@demo.kz / password123');
  console.log('PIN официанта 1111, кассира 2222, кухни 3333, старшего 4444');
  console.log('Ключ агента печати:', agentToken);
  console.log('\nТолько для разработки: эти пароли известны всем.');
}

runScript(seed);

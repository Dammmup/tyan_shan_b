/**
 * Create missing system roles and add permissions they have gained since.
 * What the owner changed in a role stays; `--reset` puts the defaults back.
 *
 *   npm run sync:roles
 */
import mongoose from 'mongoose';
import { ROLE_PERMISSIONS } from './common/role-permissions';
import { hasFlag, runScript } from './common/utils/script';
import { OrganizationSchema } from './modules/organizations/organization.schema';
import { RoleSchema } from './modules/roles/role.schema';

runScript(async () => {
  const Organization = mongoose.model('Organization', OrganizationSchema);
  const Role = mongoose.model('Role', RoleSchema);
  const reset = hasFlag('reset');

  for (const org of await Organization.find({ isActive: true }).exec()) {
    for (const [name, defaults] of Object.entries(ROLE_PERMISSIONS)) {
      const role = await Role.findOne({
        organizationId: org._id,
        name,
      }).exec();
      if (!role) {
        await Role.create({
          name,
          permissions: defaults,
          organizationId: org._id,
          isSystem: true,
        });
        console.log(`${org.name}: создана роль ${name}`);
        continue;
      }
      const missing = defaults.filter((p) => !role.permissions.includes(p));
      if (!reset) {
        if (missing.length) {
          console.log(
            `${org.name}: у роли ${name} нет прав ${missing.join(', ')}. Вернуть набор по умолчанию: --reset`,
          );
        }
        continue;
      }
      role.permissions = [...defaults];
      role.isSystem = true;
      await role.save();
      console.log(`${org.name}: роль ${name} сброшена`);
    }
  }
});

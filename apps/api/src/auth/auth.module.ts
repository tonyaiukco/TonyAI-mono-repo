import { SelectorPreferencesController, SelectorPreferencesService } from './selector-preferences.controller';
import { NoticesController } from './notices.controller';
import { Module } from '@nestjs/common';
import { AccessAdminService } from './access-admin.service';
import { AuthController } from './auth.controller';
import { PreferencesService } from './preferences.service';

@Module({
  controllers: [SelectorPreferencesController, AuthController, NoticesController],
  // The role/access mutation boundary (LP1-03). No route reaches it yet —
  // LP4-01's onboarding adds its controller.
  providers: [SelectorPreferencesService, AccessAdminService, PreferencesService],
  exports: [AccessAdminService],
})
export class AuthModule {}

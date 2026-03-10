import { Routes } from '@angular/router';
import { ConnectPageComponent } from './connect-page';
import { TradingPartnersPageComponent } from './trading-partners-page';

export const routes: Routes = [
	{ path: '', component: ConnectPageComponent },
	{ path: 'trading-partners', component: TradingPartnersPageComponent }
];

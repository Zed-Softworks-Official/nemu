import { api } from '@nemu/cloud'
import type { PlansApi } from '@nemu/controller/plans'

export const plansApi: PlansApi = {
    overview: api.plans.overview,
    home: api.plans.home,
}

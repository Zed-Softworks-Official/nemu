import type { PlansRead } from '@nemu/controller/plan-hooks'
import { createContext, useContext } from 'react'

export const PlansContext = createContext<PlansRead | null>(null)

export function usePlansRead(): PlansRead | null {
    return useContext(PlansContext)
}

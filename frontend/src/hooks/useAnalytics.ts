import { useState, useCallback } from 'react';
import api from '../services/api';
import { Analytics } from '../types';
import { getErrorMessage } from '../utils/errorMessage';

export const useAnalytics = () => {
  const [stats, setStats] = useState<Analytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchDashboardStats = useCallback(async () => {
    try {
      const response = await api.get('/analytics/dashboard');
      setStats(response.data.data);
      setError(null);
    } catch (err: any) {
      setStats(null);
      setError(getErrorMessage(err, 'Failed to fetch dashboard stats.'));
    } finally {
      setLoading(false);
    }
  }, []);

  return { stats, loading, error, fetchDashboardStats };
};

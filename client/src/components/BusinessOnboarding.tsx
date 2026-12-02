import { useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import {
  BUSINESS_TYPES,
  PREFERRED_LANGUAGES,
  createBusiness,
  type BusinessType,
  type BusinessWithRole,
  type PreferredLanguage,
} from '../lib/business-api';

interface BusinessOnboardingProps {
  user: User;
  onCreated: (business: BusinessWithRole) => void;
}

const languageLabels: Record<PreferredLanguage, string> = {
  ne: 'Nepali',
  en: 'English',
  'ne-en': 'Nepali + English',
};

const businessTypeLabels: Record<BusinessType, string> = {
  retail: 'Retail',
  education: 'Education',
  restaurant: 'Restaurant',
  other: 'Other',
};

export default function BusinessOnboarding({ user, onCreated }: BusinessOnboardingProps) {
  const [name, setName] = useState('Sajilo Retail Store');
  const [businessType, setBusinessType] = useState<BusinessType>('retail');
  const [country, setCountry] = useState('Nepal');
  const [preferredLanguage, setPreferredLanguage] = useState<PreferredLanguage>('ne-en');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');

    if (!name.trim()) {
      setError('Business name is required.');
      return;
    }

    setSubmitting(true);
    try {
      const business = await createBusiness(user, {
        name: name.trim(),
        businessType,
        country: country.trim(),
        preferredLanguage,
      });
      onCreated(business);
    } catch (requestError: unknown) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to create business.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      style={{ display: 'flex', flexDirection: 'column', gap: '12px', textAlign: 'left' }}
    >
      <p>Create your business workspace to get started.</p>
      {error && <div role="alert" style={{ color: '#b91c1c' }}>{error}</div>}

      <label>
        Business name
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
          maxLength={120}
          autoComplete="organization"
          style={{ display: 'block', width: '100%', boxSizing: 'border-box', padding: '8px' }}
        />
      </label>

      <label>
        Business type
        <select
          value={businessType}
          onChange={(event) => setBusinessType(event.target.value as BusinessType)}
          style={{ display: 'block', width: '100%', padding: '8px' }}
        >
          {BUSINESS_TYPES.map((type) => (
            <option key={type} value={type}>{businessTypeLabels[type]}</option>
          ))}
        </select>
      </label>

      <label>
        Country
        <input
          value={country}
          onChange={(event) => setCountry(event.target.value)}
          required
          maxLength={100}
          style={{ display: 'block', width: '100%', boxSizing: 'border-box', padding: '8px' }}
        />
      </label>

      <label>
        Preferred language
        <select
          value={preferredLanguage}
          onChange={(event) => setPreferredLanguage(event.target.value as PreferredLanguage)}
          style={{ display: 'block', width: '100%', padding: '8px' }}
        >
          {PREFERRED_LANGUAGES.map((language) => (
            <option key={language} value={language}>{languageLabels[language]}</option>
          ))}
        </select>
      </label>

      <button className="retry-btn" type="submit" disabled={submitting}>
        {submitting ? 'Creating business...' : 'Create business'}
      </button>
    </form>
  );
}
